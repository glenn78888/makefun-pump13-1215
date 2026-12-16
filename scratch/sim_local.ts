import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const BPS = 10_000n;
const MASK = (1n << 64n) - 1n;
const GAMMA = 0x9e3779b97f4a7c15n;
const RNG_DOMAIN_FAILED_TX = 0x6661696c65642d74n;
const RNG_DOMAIN_PUBLIC_FAIL_KEY = 0x6661696c2d6b6579n;

function mix64(z0: bigint): bigint {
  let z = z0 & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}

function keyedU64(seed: bigint, ...parts: bigint[]): bigint {
  let h = mix64((seed + GAMMA) & MASK);
  for (const p of parts) h = mix64((h ^ (p & MASK)) + GAMMA);
  return h;
}

function publicFailKey(seed: bigint): bigint {
  return keyedU64(seed, RNG_DOMAIN_PUBLIC_FAIL_KEY);
}

function txFails(failKey: bigint, seq: number, index: number, failedBps: number): boolean {
  if (failedBps <= 0) return false;
  return keyedU64(failKey, RNG_DOMAIN_FAILED_TX, BigInt(seq), BigInt(index)) % 10_000n < BigInt(failedBps);
}

interface CurveState { vq: bigint; vt: bigint; rq: bigint; rt: bigint; }
interface BotOffset { quote: bigint; tokens: bigint; }

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const feeOf = (q: bigint, bps: bigint) => (bps === 0n || q === 0n ? 0n : ceilDiv(q * bps, BPS));

function offsetReserves(recorded: CurveState, off: BotOffset): CurveState {
  let num = 1n, den = 1n;
  if (off.tokens > recorded.rt) { num = recorded.rt; den = off.tokens; }
  if (off.quote < 0n && recorded.rq * den < num * -off.quote) { num = recorded.rq; den = -off.quote; }
  const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(off.quote);
  const t = scale(off.tokens);
  return { vq: recorded.vq + q, rq: recorded.rq + q, vt: recorded.vt - t, rt: recorded.rt - t };
}

function buyTokensOutForQuote(q: bigint, s: CurveState): bigint {
  if (q <= 1n) return 0n;
  return ((q - 1n) * s.vt) / (s.vq + q - 1n);
}

function buyQuoteInForTokens(t: bigint, s: CurveState): bigint {
  if (t === 0n) return 0n;
  return (t * s.vq) / (s.vt - t) + 1n;
}

function sellQuoteOut(t: bigint, s: CurveState): bigint {
  if (t === 0n) return 0n;
  return (t * s.vq) / (s.vt + t);
}

function quoteBuyExactIn(spendable: bigint, s: CurveState, protBps: bigint, creaBps: bigint) {
  const net0 = (spendable * BPS) / (BPS + protBps + creaBps);
  const fee = feeOf(net0, protBps);
  const cFee = feeOf(net0, creaBps);
  const over = net0 + fee + cFee > spendable ? net0 + fee + cFee - spendable : 0n;
  const q0 = net0 - over;
  const t = buyTokensOutForQuote(q0, s);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n) return { q: 0n, t: 0n, fee: 0n, cFee: 0n, paid: 0n };
    const q = buyQuoteInForTokens(tc, s);
    const f = feeOf(q, protBps);
    const cf = feeOf(q, creaBps);
    return { q, t: tc, fee: f, cFee: cf, paid: q + f + cf };
  }
  return { q: q0, t, fee, cFee, paid: q0 + fee + cFee };
}

function quoteSell(t: bigint, s: CurveState, protBps: bigint, creaBps: bigint) {
  const q = sellQuoteOut(t, s);
  const fee = feeOf(q, protBps);
  const cFee = feeOf(q, creaBps);
  return { q, fee, cFee, proceeds: q - fee - cFee };
}

export interface SimSummary {
  label: string;
  netPnlSol: number;
  netPnlLamports: bigint;
  returnPct: number;
  maxDrawdownPct: number;
  fills: number;
  rejected: number;
  failed: number;
  distinctMints: number;
  qualifyingMints: number;
  roundTrips: number;
  wins: number;
  winRatePct: number;
  feesSol: number;
  txFeesSol: number;
  top3ShareSol: number;
  withoutTop3Sol: number;
  compliant: boolean;
  actionLogSha256: string;
  perMintPnl: Map<string, bigint>;
  rejectBreakdown: Map<string, number>;
}

interface MintRt {
  recorded: CurveState;
  lastSlot: number;
  lastFeeBps: bigint;
  lastCreatorBps: bigint;
  offset: BotOffset;
  complete: boolean;
}

interface PendingOrder {
  seq: number;
  index: number;
  decidedSlot: number;
  resolveSlot: number;
  order: any;
  decidedReserves: CurveState | null;
}

export async function loadAllEvents(): Promise<any[]> {
  const dataDir = path.resolve('kit/dataset/events');
  const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();
  const events: any[] = [];
  for (const file of files) {
    const stream = fs.createReadStream(path.join(dataDir, file)).pipe(zlib.createGunzip());
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      events.push(JSON.parse(line));
    }
  }
  return events;
}

export async function runReplayOnEvents(
  label: string,
  events: any[],
  botCmd: string[],
  opts: { seed?: bigint; feeMult?: bigint; startCapital?: bigint } = {},
): Promise<SimSummary> {
  const seed = opts.seed ?? 42n;
  const feeMult = opts.feeMult ?? 1n;
  const startCapital = opts.startCapital ?? 10_000_000_000n;
  const latencySlots = 2;
  const maxOpenPositions = 5;
  const maxOrderBps = 100n;
  const maxOrdersPerBatch = 16;
  const protFallback = 95n;
  const creaFallback = 30n;
  const baseFee = 5_000n;
  const prioFee = 100_000n;
  const txFee = (baseFee + prioFee) * feeMult;
  const failedBps = 200;
  const failKey = publicFailKey(seed);
  const minBuyForRT = 10_000_000n;

  // Group events into slot batches (only keeping mints that have CreateEvent in this slice)
  const validMints = new Set<string>();
  const filtered: any[] = [];
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      if (!validMints.has(e.mint)) { validMints.add(e.mint); filtered.push(e); }
    } else if (validMints.has(e.mint)) {
      filtered.push(e);
    }
  }

  const slotBatches: { slot: number; events: any[] }[] = [];
  for (const e of filtered) {
    const last = slotBatches[slotBatches.length - 1];
    if (last && last.slot === e.slot) last.events.push(e);
    else slotBatches.push({ slot: e.slot, events: [e] });
  }
  const endSlot = slotBatches.length > 0 ? slotBatches[slotBatches.length - 1].slot : 0;

  // Spawn bot process
  const proc = spawn(botCmd[0], botCmd.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrBuf = '';
  proc.stderr.on('data', d => { stderrBuf += d.toString(); });
  const rlOut = readline.createInterface({ input: proc.stdout });
  const lineIter = rlOut[Symbol.asyncIterator]();

  const sendLine = (obj: any) => {
    proc.stdin.write(JSON.stringify(obj) + '\n');
  };

  const hello = {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: seed.toString(),
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: startCapital.toString() },
    caps: {
      max_open_positions: maxOpenPositions,
      max_order_bps_of_real_reserve: Number(maxOrderBps),
      max_orders_per_batch: maxOrdersPerBatch,
      shorts: false,
      leverage: false,
    },
    latency_slots: latencySlots,
    fees: {
      protocol_bps_fallback: Number(protFallback),
      creator_bps_fallback: Number(creaFallback),
      base_fee_lamports: baseFee.toString(),
      priority_fee_lamports: prioFee.toString(),
      failed_tx_bps: failedBps,
    },
  };
  sendLine(hello);

  const mints = new Map<string, MintRt>();
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const pending: PendingOrder[] = [];
  const usedIds = new Set<string>();
  const perMintPnl = new Map<string, bigint>();
  const openRT = new Map<string, { bought: bigint; pnl: bigint }>();
  const qualifiedMints = new Set<string>();
  const filledMints = new Set<string>();
  const rejectBreakdown = new Map<string, number>();

  let cash = startCapital;
  let peakEquity = startCapital;
  let maxDd = 0;
  let fillsCount = 0;
  let rejectedCount = 0;
  let failedCount = 0;
  let roundTrips = 0;
  let wins = 0;
  let feesTotal = 0n;
  let txFeesTotal = 0n;
  let closeCounter = 0;
  let undelivered: any[] = [];
  const hasher = crypto.createHash('sha256');

  const addMintPnl = (mint: string, delta: bigint) => {
    perMintPnl.set(mint, (perMintPnl.get(mint) ?? 0n) + delta);
    const rt = openRT.get(mint);
    if (rt) rt.pnl += delta;
  };

  const closeRT = (mint: string) => {
    const rt = openRT.get(mint);
    if (!rt) return;
    roundTrips++;
    if (rt.pnl > 0n) wins++;
    if (rt.bought >= minBuyForRT) qualifiedMints.add(mint);
    openRT.delete(mint);
  };

  const getReserves = (m: MintRt): CurveState => offsetReserves(m.recorded, m.offset);

  const getFees = (m: MintRt): { prot: bigint; crea: bigint; fb: boolean } => {
    if (m.lastFeeBps === 0n) return { prot: protFallback * feeMult, crea: creaFallback * feeMult, fb: true };
    return { prot: m.lastFeeBps * feeMult, crea: m.lastCreatorBps * feeMult, fb: false };
  };

  const forceClose = (mint: string, why: 'complete' | 'flatten', slot: number) => {
    const pos = positions.get(mint);
    if (!pos || pos.tokens === 0n) return;
    const m = mints.get(mint)!;
    const s = getReserves(m);
    const f = getFees(m);
    const sq = quoteSell(pos.tokens, s, f.prot, f.crea);
    let q = sq.q;
    let fee = sq.fee;
    let cFee = sq.cFee;
    if (q > s.rq) {
      q = s.rq;
      fee = feeOf(q, f.prot);
      cFee = feeOf(q, f.crea);
    }
    const proceeds = q - fee - cFee;
    const n = closeCounter++;
    if (proceeds <= txFee) {
      // writeoff
      undelivered.push({
        client_id: `_writeoff_${n}`, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: '0', token_amount: pos.tokens.toString(),
        fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: false,
      });
    } else {
      const net = proceeds - txFee;
      cash += net;
      feesTotal += fee + cFee;
      txFeesTotal += txFee;
      m.offset.quote -= q;
      m.offset.tokens -= pos.tokens;
      addMintPnl(mint, net);
      undelivered.push({
        client_id: `_${why}_${n}`, mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot, slot, quote_lamports: proceeds.toString(), token_amount: pos.tokens.toString(),
        fee_lamports: (fee + cFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: f.fb,
      });
    }
    positions.delete(mint);
    closeRT(mint);
  };

  const resolvePendingAt = (slot: number) => {
    // Resolve all pending with resolveSlot === slot in send order
    const spentBySeqMint = new Map<string, bigint>();
    for (let i = 0; i < pending.length; ) {
      if (pending[i].resolveSlot !== slot) { i++; continue; }
      const p = pending.splice(i, 1)[0];
      const o = p.order;
      const reject = (reason: string) => {
        rejectedCount++;
        rejectBreakdown.set(reason, (rejectBreakdown.get(reason) ?? 0) + 1);
        undelivered.push({
          client_id: o.client_id, mint: o.mint, side: o.side, status: 'rejected', reason,
          decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
          fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: false,
        });
      };

      if (p.index >= maxOrdersPerBatch) { reject('max_orders_per_batch'); continue; }
      if (usedIds.has(o.client_id)) { reject('duplicate_client_id'); continue; }
      usedIds.add(o.client_id);

      const amt = BigInt(o.side === 'buy' ? o.quote_lamports : o.token_amount);
      if (amt === 0n) { reject('zero_amount'); continue; }
      const m = mints.get(o.mint);
      if (!m || !p.decidedReserves) { reject('not_in_universe'); continue; }
      if (m.complete) { reject('token_complete'); continue; }

      const s = getReserves(m);
      const f = getFees(m);
      const pos = positions.get(o.mint);

      if (o.side === 'buy') {
        if (!pos && positions.size >= maxOpenPositions) { reject('max_open_positions'); continue; }
        const maxBuy = (p.decidedReserves.rq * maxOrderBps) / BPS;
        const smKey = `${p.seq}:${o.mint}`;
        const prevSpent = spentBySeqMint.get(smKey) ?? 0n;
        if (prevSpent + amt > maxBuy) { reject('max_order_size'); continue; }
        spentBySeqMint.set(smKey, prevSpent + amt);

        const qActual = quoteBuyExactIn(amt, s, f.prot, f.crea);
        if (qActual.t === 0n) { reject('zero_amount'); continue; }
        const qDec = quoteBuyExactIn(amt, p.decidedReserves, f.prot, f.crea);
        if (qDec.t > 0n) {
          const minTokens = (qDec.t * (BPS - BigInt(o.max_slippage_bps))) / BPS;
          if (qActual.t < minTokens) { reject('max_slippage'); continue; }
        }
        if (cash < qActual.paid + txFee) { reject('insufficient_cash'); continue; }

        if (txFails(failKey, p.seq, p.index, failedBps)) {
          failedCount++;
          cash -= txFee;
          txFeesTotal += txFee;
          addMintPnl(o.mint, -txFee);
          undelivered.push({
            client_id: o.client_id, mint: o.mint, side: 'buy', status: 'failed', reason: null,
            decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
            fee_lamports: '0', tx_fee_lamports: txFee.toString(), fee_fallback: f.fb,
          });
          continue;
        }

        const totalSpend = qActual.paid + txFee;
        cash -= totalSpend;
        feesTotal += qActual.fee + qActual.cFee;
        txFeesTotal += txFee;
        m.offset.quote += qActual.q;
        m.offset.tokens += qActual.t;
        if (!pos) {
          positions.set(o.mint, { tokens: qActual.t, cost: totalSpend });
          openRT.set(o.mint, { bought: qActual.paid, pnl: -totalSpend });
          perMintPnl.set(o.mint, (perMintPnl.get(o.mint) ?? 0n) - totalSpend);
        } else {
          pos.tokens += qActual.t;
          pos.cost += totalSpend;
          const rt = openRT.get(o.mint)!;
          rt.bought += qActual.paid;
          addMintPnl(o.mint, -totalSpend);
        }
        fillsCount++;
        filledMints.add(o.mint);
        undelivered.push({
          client_id: o.client_id, mint: o.mint, side: 'buy', status: 'filled', reason: null,
          decided_slot: p.decidedSlot, slot, quote_lamports: qActual.paid.toString(), token_amount: qActual.t.toString(),
          fee_lamports: (qActual.fee + qActual.cFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: f.fb,
        });
      } else {
        if (!pos || pos.tokens < amt) { reject('insufficient_tokens'); continue; }
        const qActual = quoteSell(amt, s, f.prot, f.crea);
        if (qActual.q > s.rq) { reject('max_order_size'); continue; }
        if (qActual.proceeds <= 0n) { reject('zero_amount'); continue; }
        const qDec = quoteSell(amt, p.decidedReserves, f.prot, f.crea);
        if (qDec.proceeds > 0n) {
          const minProc = (qDec.proceeds * (BPS - BigInt(o.max_slippage_bps))) / BPS;
          if (qActual.proceeds < minProc) { reject('max_slippage'); continue; }
        }
        if (cash < txFee) { reject('insufficient_cash'); continue; }

        if (txFails(failKey, p.seq, p.index, failedBps)) {
          failedCount++;
          cash -= txFee;
          txFeesTotal += txFee;
          addMintPnl(o.mint, -txFee);
          undelivered.push({
            client_id: o.client_id, mint: o.mint, side: 'sell', status: 'failed', reason: null,
            decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
            fee_lamports: '0', tx_fee_lamports: txFee.toString(), fee_fallback: f.fb,
          });
          continue;
        }

        const net = qActual.proceeds - txFee;
        cash += net;
        feesTotal += qActual.fee + qActual.cFee;
        txFeesTotal += txFee;
        m.offset.quote -= qActual.q;
        m.offset.tokens -= amt;
        addMintPnl(o.mint, net);
        if (amt === pos.tokens) {
          positions.delete(o.mint);
          closeRT(o.mint);
        } else {
          const rem = pos.tokens - amt;
          pos.cost = (pos.cost * rem) / pos.tokens;
          pos.tokens = rem;
        }
        fillsCount++;
        filledMints.add(o.mint);
        undelivered.push({
          client_id: o.client_id, mint: o.mint, side: 'sell', status: 'filled', reason: null,
          decided_slot: p.decidedSlot, slot, quote_lamports: qActual.proceeds.toString(), token_amount: amt.toString(),
          fee_lamports: (qActual.fee + qActual.cFee).toString(), tx_fee_lamports: txFee.toString(), fee_fallback: f.fb,
        });
      }
    }
  };

  const computeEquity = (): bigint => {
    let eq = cash;
    for (const [mint, pos] of positions) {
      const m = mints.get(mint);
      if (!m) continue;
      const s = getReserves(m);
      const f = getFees(m);
      const sq = quoteSell(pos.tokens, s, f.prot, f.crea);
      const q = sq.q > s.rq ? s.rq : sq.q;
      const proc = q - feeOf(q, f.prot) - feeOf(q, f.crea);
      if (proc > txFee) eq += proc - txFee;
    }
    return eq;
  };

  const updateDd = () => {
    const eq = computeEquity();
    if (eq > peakEquity) peakEquity = eq;
    if (peakEquity > 0n) {
      const dd = Number(peakEquity - eq) / Number(peakEquity);
      if (dd > maxDd) maxDd = dd;
    }
  };

  let seq = 0;
  let lastSlot = -1;
  for (const sb of slotBatches) {
    // First resolve any pending orders whose resolveSlot < sb.slot
    const dueBefore = new Set<number>();
    for (const p of pending) if (p.resolveSlot < sb.slot) dueBefore.add(p.resolveSlot);
    for (const rs of [...dueBefore].sort((a, b) => a - b)) resolvePendingAt(rs);

    // Apply this slot's chain events
    for (const e of sb.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          recorded: {
            vq: BigInt(e.virtual_quote_reserves),
            vt: BigInt(e.virtual_token_reserves),
            rq: 0n,
            rt: BigInt(e.real_token_reserves),
          },
          lastSlot: e.slot,
          lastFeeBps: 0n,
          lastCreatorBps: BigInt(e.creator_fee_bps ?? '30'),
          offset: { quote: 0n, tokens: 0n },
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint);
        if (m) {
          m.recorded = {
            vq: BigInt(e.virtual_quote_reserves),
            vt: BigInt(e.virtual_token_reserves),
            rq: BigInt(e.real_quote_reserves),
            rt: BigInt(e.real_token_reserves),
          };
          m.lastSlot = e.slot;
          m.lastFeeBps = BigInt(e.fee_basis_points);
          m.lastCreatorBps = BigInt(e.creator_fee_basis_points);
        }
      } else if (e.event === 'CompleteEvent') {
        const m = mints.get(e.mint);
        if (m) {
          m.complete = true;
          if (positions.has(e.mint)) forceClose(e.mint, 'complete', e.slot);
        }
      }
    }

    // Resolve any pending orders with resolveSlot === sb.slot (after slot's trades!)
    resolvePendingAt(sb.slot);
    updateDd();

    // Build marks for held or pending mints
    const markMints = new Set<string>(positions.keys());
    for (const p of pending) markMints.add(p.order.mint);
    const marks: any[] = [];
    for (const mm of [...markMints].sort()) {
      const m = mints.get(mm);
      if (!m) continue;
      const s = getReserves(m);
      marks.push({
        mint: mm, slot: m.lastSlot,
        virtual_token_reserves: s.vt.toString(),
        virtual_quote_reserves: s.vq.toString(),
        real_token_reserves: s.rt.toString(),
        real_quote_reserves: s.rq.toString(),
      });
    }

    const account = {
      cash_lamports: cash.toString(),
      positions: [...positions.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([mint, p]) => ({
        mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString(),
      })),
    };

    const batchMsg = {
      type: 'batch',
      seq,
      slot: sb.slot,
      events: sb.events,
      marks,
      fills: undelivered,
      account,
    };
    undelivered = [];
    sendLine(batchMsg);

    const next = await lineIter.next();
    if (next.done) throw new Error(`Bot exited early at seq ${seq}. stderr: ${stderrBuf}`);
    const replyLine = next.value;
    hasher.update(replyLine + '\n');
    const reply = JSON.parse(replyLine);
    if (reply.type !== 'reply' || reply.seq !== seq) {
      throw new Error(`Protocol error at seq ${seq}: got ${replyLine}`);
    }

    for (let idx = 0; idx < reply.orders.length; idx++) {
      const o = reply.orders[idx];
      const m = mints.get(o.mint);
      const rSlot = sb.slot + latencySlots;
      if (rSlot > endSlot) {
        rejectedCount++;
        rejectBreakdown.set('after_end', (rejectBreakdown.get('after_end') ?? 0) + 1);
      } else {
        pending.push({
          seq, index: idx, decidedSlot: sb.slot, resolveSlot: rSlot, order: o,
          decidedReserves: m ? getReserves(m) : null,
        });
      }
    }
    seq++;
    lastSlot = sb.slot;
  }

  // Resolve any remaining pending <= endSlot
  const remSlots = [...new Set(pending.map(p => p.resolveSlot))].filter(s => s <= endSlot).sort((a, b) => a - b);
  for (const rs of remSlots) resolvePendingAt(rs);

  // Flatten all remaining open positions
  for (const mint of [...positions.keys()].sort()) {
    forceClose(mint, 'flatten', endSlot);
  }
  updateDd();

  const doneMsg = {
    type: 'done',
    seq,
    reason: 'end_of_data',
    account: { cash_lamports: cash.toString(), positions: [] },
  };
  sendLine(doneMsg);
  proc.stdin.end();
  await new Promise<void>(res => proc.on('close', () => res()));
  if (stderrBuf.trim()) {
    // Only log first 300 chars if any error
    if (stderrBuf.includes('Error')) console.error(`[bot stderr ${label}]:`, stderrBuf.slice(0, 400));
  }

  const netLamports = cash - startCapital;
  const sortedPnls = [...perMintPnl.values()].sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));
  const top3 = (sortedPnls[0] ?? 0n) + (sortedPnls[1] ?? 0n) + (sortedPnls[2] ?? 0n);

  return {
    label,
    netPnlSol: Number(netLamports) / 1e9,
    netPnlLamports: netLamports,
    returnPct: Number(netLamports) / Number(startCapital) * 100,
    maxDrawdownPct: maxDd * 100,
    fills: fillsCount,
    rejected: rejectedCount,
    failed: failedCount,
    distinctMints: filledMints.size,
    qualifyingMints: qualifiedMints.size,
    roundTrips,
    wins,
    winRatePct: roundTrips > 0 ? (wins / roundTrips) * 100 : 0,
    feesSol: Number(feesTotal) / 1e9,
    txFeesSol: Number(txFeesTotal) / 1e9,
    top3ShareSol: Number(top3) / 1e9,
    withoutTop3Sol: Number(netLamports - top3) / 1e9,
    compliant: qualifiedMints.size >= 20 && maxDd <= 0.5,
    actionLogSha256: hasher.digest('hex'),
    perMintPnl,
    rejectBreakdown,
  };
}

// CLI driver: evaluates bot across Full 24h, Q0..Q3 (4 x 6h), 2x Fees, Determinism check, and 20-copy bootstrap stress
if (process.argv[1]?.endsWith('sim_local.ts')) {
  const botEntry = process.argv[2] ?? 'main.ts';
  const mode = process.argv[3] ?? 'full'; // 'full' | 'fast' | 'stress'
  const events = await loadAllEvents();
  const minSlot = events[0].slot;
  const maxSlot = events[events.length - 1].slot;
  const qSpan = Math.ceil((maxSlot - minSlot + 1) / 4);

  const printRow = (r: SimSummary) => {
    const ok = r.compliant ? 'OK' : 'FAIL';
    console.log(
      `${r.label.padEnd(14)} | PnL:${(r.netPnlSol >= 0 ? '+' : '') + r.netPnlSol.toFixed(4).padStart(7)} SOL (${(r.returnPct >= 0 ? '+' : '') + r.returnPct.toFixed(2).padStart(6)}%) | ` +
      `DD:${r.maxDrawdownPct.toFixed(2).padStart(5)}% | Qmints:${String(r.qualifyingMints).padStart(3)} [${ok.padEnd(4)}] | ` +
      `RT:${String(r.roundTrips).padStart(3)} Win:${r.winRatePct.toFixed(1).padStart(4)}% | Fills:${String(r.fills).padStart(4)} Rej:${String(r.rejected).padStart(3)} | ` +
      `exTop3:${(r.withoutTop3Sol >= 0 ? '+' : '') + r.withoutTop3Sol.toFixed(3)} SOL | Fees:${(r.feesSol + r.txFeesSol).toFixed(3)}`
    );
  };

  console.log(`=== EVALUATING ${botEntry} (mode=${mode}) ===`);
  const quarters: any[][] = [[], [], [], []];
  for (const e of events) {
    const q = Math.min(3, Math.floor((e.slot - minSlot) / qSpan));
    quarters[q].push(e);
  }

  // Run Q0..Q3 (each is an independent 6-hour window!)
  const qResults: SimSummary[] = [];
  for (let q = 0; q < 4; q++) {
    const r = await runReplayOnEvents(`Q${q} (6h)`, quarters[q], ['node', botEntry], { seed: BigInt(100 + q) });
    qResults.push(r);
    printRow(r);
  }

  // Run Full 24h + 2x Fees + Determinism check
  const full1 = await runReplayOnEvents('Full 24h (1x)', events, ['node', botEntry], { seed: 42n });
  printRow(full1);

  if (mode !== 'fast') {
    const full2 = await runReplayOnEvents('Full 24h #2', events, ['node', botEntry], { seed: 42n });
    const detOk = full1.actionLogSha256 === full2.actionLogSha256 && full1.netPnlLamports === full2.netPnlLamports;
    console.log(`Determinism check: ${detOk ? 'PASS (byte-identical action log!)' : 'FAIL!!!'} sha256=${full1.actionLogSha256.slice(0, 16)}...`);

    const full2x = await runReplayOnEvents('Full 24h (2x)', events, ['node', botEntry], { seed: 42n, feeMult: 2n });
    printRow(full2x);

    if (full1.rejectBreakdown.size > 0) {
      console.log('Reject breakdown (24h):', Object.fromEntries(full1.rejectBreakdown));
    }

    // Also test 3 overlapping shifted 6h windows (hours 3-9, 9-15, 15-21)
    for (const startH of [3, 9, 15]) {
      const s0 = minSlot + Math.floor((maxSlot - minSlot) * (startH / 24));
      const s1 = minSlot + Math.floor((maxSlot - minSlot) * ((startH + 6) / 24));
      const slice = events.filter(e => e.slot >= s0 && e.slot < s1);
      const rs = await runReplayOnEvents(`H${startH}-${startH + 6} (6h)`, slice, ['node', botEntry], { seed: BigInt(200 + startH) });
      printRow(rs);
    }
  }

  if (mode === 'stress') {
    // Bootstrap 20 synthetic 6h subsets by randomly sampling 25% of mints (equivalent to 6h coin count)
    const mintEvents = new Map<string, any[]>();
    for (const e of events) {
      let arr = mintEvents.get(e.mint);
      if (!arr) { arr = []; mintEvents.set(e.mint, arr); }
      arr.push(e);
    }
    const allMints = [...mintEvents.keys()].sort();
    const pnls: number[] = [];
    let lossCount = 0;
    let compCount = 0;
    let rngState = 123456789n;
    const nextRand = () => {
      rngState = (rngState + GAMMA) & MASK;
      return Number(mix64(rngState) % 1_000_000n) / 1_000_000;
    };
    for (let k = 0; k < 20; k++) {
      // Pick 25% of mints randomly (representing a 6h cross-section of coins)
      const picked = new Set<string>();
      for (const m of allMints) if (nextRand() < 0.25) picked.add(m);
      const subEvents = events.filter(e => picked.has(e.mint));
      const r = await runReplayOnEvents(`Stress#${k}`, subEvents, ['node', botEntry], { seed: BigInt(1000 + k) });
      pnls.push(r.netPnlSol);
      if (r.netPnlSol <= 0) lossCount++;
      if (r.compliant) compCount++;
    }
    pnls.sort((a, b) => a - b);
    const p10 = pnls[Math.floor(pnls.length * 0.1)];
    const med = pnls[Math.floor(pnls.length * 0.5)];
    const p90 = pnls[Math.floor(pnls.length * 0.9)];
    console.log(`Stress (20x 25%-mint copies): p10=${p10.toFixed(4)} med=${med.toFixed(4)} p90=${p90.toFixed(4)} SOL | losses=${lossCount}/20 | compliant=${compCount}/20`);
  }
}
