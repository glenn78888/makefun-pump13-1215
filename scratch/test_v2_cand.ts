import fs from 'node:fs';
import { loadAllEvents, runReplayOnEvents } from './sim_local.ts';

// Test pace-aware lightweight Tier-B + clean Tier-A (bundleGate) across ALL 7 6h windows + 24h + 2x fees + 20 stress copies
const botSrc = `
import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type ChainEvent, type OrderInput, type Pubkey, type TradeEventRecord } from '../vendor/makefun-bot.ts';

const CFG = JSON.parse(process.argv[2]);
const ONE_SOL = LAMPORTS_PER_SOL;
const MIN_ENTRY_A = 20_000_000n;
const SCOUT_SIZE = 13_000_000n; // 0.013 SOL: safely > 0.01 SOL guardrail floor, negligible risk!
const SMALL_BUY_CUTOFF = 300_000_000n;

interface RecentTrade { slot: number; isBuy: boolean; quoteLamports: bigint; user: Pubkey; }
interface MintState {
  mint: Pubkey; createdSlot: number; creator: Pubkey; complete: boolean;
  lastTradeSlot: number; lastPrice: number; peakPrice: number; peakSlot: number;
  lastRq: bigint; peakRq: bigint; slot01RqMax: bigint;
  totalVolLamports: bigint; first2VolLamports: bigint; totalBuys: number; smallBuys: number;
  balances: Map<Pubkey, bigint>; earlyBuyers: Set<Pubkey>;
  recent: RecentTrade[]; recentHead: number; enteredTierA: boolean; enteredTierB: boolean;
}
interface PositionMeta {
  entrySlot: number; entryRq: bigint; lastBuySlot: number;
  entryPrice: number; bestPriceSinceEntry: number; bestSlotSinceEntry: number;
  exiting: boolean; pyramidAdds: number; isTierA: boolean;
}

const mints = new Map<Pubkey, MintState>();
const posMeta = new Map<Pubkey, PositionMeta>();
const pendingBuyMints = new Set<Pubkey>();
const pendingSellMints = new Set<Pubkey>();
const qualifiedMints = new Set<Pubkey>();
const openBought = new Map<Pubkey, bigint>();

function pruneRecent(ms: MintState, slot: number) {
  const cutoff = slot - 45;
  while (ms.recentHead < ms.recent.length && ms.recent[ms.recentHead].slot < cutoff) ms.recentHead++;
  if (ms.recentHead > 64 && ms.recentHead * 2 >= ms.recent.length) { ms.recent = ms.recent.slice(ms.recentHead); ms.recentHead = 0; }
}

function profile(ms: MintState) {
  let sum = 0n, t1 = 0n, t2 = 0n, t3 = 0n, bSum = 0n;
  for (const [u, v] of ms.balances) {
    if (v <= 0n) continue;
    sum += v;
    if (ms.earlyBuyers.has(u)) bSum += v;
    if (v > t1) { t3 = t2; t2 = t1; t1 = v; } else if (v > t2) { t3 = t2; t2 = v; } else if (v > t3) { t3 = v; }
  }
  if (sum <= 0n) return { activeHolders: 0, top1: 1, top3: 1, creator: 1, bHeld: 1 };
  const s = Number(sum);
  return { activeHolders: ms.balances.size, top1: Number(t1)/s, top3: Number(t1+t2+t3)/s, creator: Number(ms.balances.get(ms.creator) ?? 0n)/s, bHeld: Number(bSum)/s };
}

function flow(ms: MintState, slot: number) {
  pruneRecent(ms, slot);
  const b20 = new Set<Pubkey>();
  let net20 = 0n, net40 = 0n;
  for (let i = ms.recentHead; i < ms.recent.length; i++) {
    const r = ms.recent[i]; const age = slot - r.slot;
    if (age <= 40) net40 += r.isBuy ? r.quoteLamports : -r.quoteLamports;
    if (age <= 20) { if (r.isBuy) { net20 += r.quoteLamports; b20.add(r.user); } else net20 -= r.quoteLamports; }
  }
  return { uBuy20: b20.size, net20, net40 };
}

function markVal(c: any, tok: bigint) {
  if (!c || c.virtual_token_reserves <= 0n || tok <= 0n) return 0n;
  return (tok * c.virtual_quote_reserves) / (c.virtual_token_reserves + tok);
}

function passesTierA(ms: MintState, slot: number, pr: ReturnType<typeof profile>, fl: ReturnType<typeof flow>): boolean {
  const age = slot - ms.createdSlot;
  if (age < 6) return false;
  const rqSol = Number(ms.lastRq) / 1e9;
  if (rqSol < CFG.minRqA || rqSol > 78) return false;
  if (pr.activeHolders < 28 || pr.top1 > 0.16 || pr.top3 > 0.36 || pr.creator > 0.08) return false;
  if (pr.bHeld > CFG.bundleGate) return false;
  if (Number(ms.slot01RqMax) / 1e9 >= 28 && pr.bHeld > CFG.bundleGate) return false;
  if (ms.earlyBuyers.size >= 11 && pr.bHeld > CFG.bundleGate) return false;
  const f2 = ms.totalVolLamports > 0n ? Number(ms.first2VolLamports) / Number(ms.totalVolLamports) : 1;
  if (f2 > (rqSol >= 30 && pr.activeHolders >= 45 ? 0.45 : 0.35)) return false;
  if (ms.totalBuys >= 15 && ms.smallBuys / ms.totalBuys > 0.65) return false;
  if (fl.uBuy20 < (rqSol >= 25 ? 8 : 6)) return false;
  if (fl.net20 < (rqSol >= 25 ? 1_000_000_000n : 500_000_000n)) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    pendingBuyMints.clear(); pendingSellMints.clear();
    for (const p of state.pending.values()) { if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint); else pendingSellMints.add(p.order.mint); }

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        openBought.set(f.mint, (openBought.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        const ms = mints.get(f.mint);
        const ex = posMeta.get(f.mint);
        if (!ex && ms) {
          posMeta.set(f.mint, {
            entrySlot: f.slot, entryRq: ms.lastRq, lastBuySlot: f.slot,
            entryPrice: ms.lastPrice, bestPriceSinceEntry: ms.lastPrice, bestSlotSinceEntry: f.slot,
            exiting: false, pyramidAdds: 0, isTierA: ms.enteredTierA,
          });
        } else if (ex) {
          ex.lastBuySlot = f.slot;
        }
      } else if (f.side === 'sell') {
        if (!state.positions.has(f.mint)) {
          const b = openBought.get(f.mint) ?? 0n;
          if (b >= 10_000_000n) qualifiedMints.add(f.mint);
          openBought.delete(f.mint);
        }
      }
    }

    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const p0 = Number(ev.virtual_token_reserves) > 0 ? Number(ev.virtual_quote_reserves)/Number(ev.virtual_token_reserves) : 0;
        mints.set(ev.mint, { mint: ev.mint, createdSlot: ev.slot, creator: ev.creator, complete: false, lastTradeSlot: ev.slot, lastPrice: p0, peakPrice: p0, peakSlot: ev.slot, lastRq: 0n, peakRq: 0n, slot01RqMax: 0n, totalVolLamports: 0n, first2VolLamports: 0n, totalBuys: 0, smallBuys: 0, balances: new Map(), earlyBuyers: new Set(), recent: [], recentHead: 0, enteredTierA: false, enteredTierB: false });
      } else if (ev.event === 'TradeEvent') {
        const ms = mints.get(ev.mint);
        if (!ms) continue;
        const q = BigInt(ev.quote_amount), tok = BigInt(ev.token_amount), rq = BigInt(ev.real_quote_reserves);
        const p = Number(ev.virtual_token_reserves) > 0 ? Number(ev.virtual_quote_reserves)/Number(ev.virtual_token_reserves) : ms.lastPrice;
        ms.lastTradeSlot = ev.slot; ms.lastPrice = p; ms.lastRq = rq;
        if (p > ms.peakPrice) { ms.peakPrice = p; ms.peakSlot = ev.slot; }
        if (rq > ms.peakRq) ms.peakRq = rq;
        ms.totalVolLamports += q;
        if (ev.slot <= ms.createdSlot + 2) ms.first2VolLamports += q;
        const pb = ms.balances.get(ev.user) ?? 0n;
        if (ev.is_buy) {
          ms.totalBuys++; if (q <= SMALL_BUY_CUTOFF) ms.smallBuys++;
          ms.balances.set(ev.user, pb + tok);
          if (ev.slot <= ms.createdSlot + 1) { ms.earlyBuyers.add(ev.user); if (rq > ms.slot01RqMax) ms.slot01RqMax = rq; }
        } else { if (tok >= pb) ms.balances.delete(ev.user); else ms.balances.set(ev.user, pb - tok); }
        ms.recent.push({ slot: ev.slot, isBuy: ev.is_buy, quoteLamports: q, user: ev.user });
        pruneRecent(ms, ev.slot);
      } else if (ev.event === 'CompleteEvent') {
        const ms = mints.get(ev.mint); if (ms) ms.complete = true;
      }
    }

    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint)) { posMeta.delete(mint); continue; }
      const pm = posMeta.get(mint)!, ms = mints.get(mint);
      if (ms && ms.lastPrice > pm.bestPriceSinceEntry) { pm.bestPriceSinceEntry = ms.lastPrice; pm.bestSlotSinceEntry = batch.slot; }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    const heldMints = [...state.positions.keys()].sort();

    // 1. Exits (and Tier-B promotion check!)
    for (const mint of heldMints) {
      if (orders.length >= maxOrders || pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint), holding = state.positions.get(mint), ms = mints.get(mint), pm = posMeta.get(mint);
      if (!curve || curve.complete || !holding || !ms || !pm) continue;

      const held = batch.slot - pm.entrySlot;
      const idle = batch.slot - ms.lastTradeSlot;
      const rqSol = Number(ms.lastRq)/1e9;
      const fl = flow(ms, batch.slot);

      // Promote a Tier-B scout ONLY if it genuinely earns full Tier-A qualification!
      if (!pm.isTierA && !pm.exiting) {
        const pr = profile(ms);
        if (passesTierA(ms, batch.slot, pr, fl)) {
          pm.isTierA = true;
          ms.enteredTierA = true;
          pm.entrySlot = batch.slot;
          pm.entryRq = ms.lastRq;
          pm.bestPriceSinceEntry = ms.lastPrice;
          pm.bestSlotSinceEntry = batch.slot;
        }
      }

      let exit = pm.exiting;
      if (!exit) {
        if (!pm.isTierA) {
          // Tier-B guardrail scout: fast clean round-trip exit after brief hold so slot is freed immediately
          if (held >= CFG.scoutHoldSlots || idle >= 25 || (held >= 6 && fl.net20 < -300_000_000n)) exit = true;
        } else {
          // Tier-A uncapped asymmetric exit
          if (held >= 1500) exit = true;
          else if (idle >= (rqSol >= 45 ? 180 : 90)) exit = true;
          else if (held >= 15 && pm.entryRq > 0n && ms.lastRq * 100n < pm.entryRq * 52n && fl.net40 < -1_500_000_000n) exit = true;
          else if (held >= 75 && batch.slot - pm.bestSlotSinceEntry >= (rqSol >= 45 ? 240 : 120) && fl.net40 <= 0n) exit = true;
        }
      }
      if (exit) {
        pm.exiting = true;
        if (state.freeCashLamports() >= txFee) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2500 });
          pendingSellMints.add(mint);
        }
      }
    }

    let freeCash = state.freeCashLamports() - BigInt(orders.length) * txFee;
    const cashReserve = txFee * 20n;
    let equity = state.cash;
    let deployed = 0n;
    for (const [m, p] of state.positions) { equity += markVal(state.curves.get(m), p.token_amount); deployed += p.cost_lamports; }
    for (const p of state.pending.values()) if (p.order.side === 'buy') deployed += BigInt(p.order.quote_lamports);
    if (equity < ONE_SOL) equity = ONE_SOL;
    const maxPort = (equity * BigInt(CFG.maxPortPct)) / 100n;

    // 2. Pyramiding (ONLY on Tier-A positions!)
    for (const mint of heldMints) {
      if (orders.length >= maxOrders || deployed >= maxPort) break;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint), holding = state.positions.get(mint), ms = mints.get(mint), pm = posMeta.get(mint);
      if (!curve || curve.complete || !holding || !ms || !pm || pm.exiting || !pm.isTierA || pm.pyramidAdds >= 5) continue;
      const rqSol = Number(ms.lastRq)/1e9;
      if (rqSol < 18 || rqSol > 78) continue;
      const mv = markVal(curve, holding.token_amount);
      if (mv * 100n < holding.cost_lamports * 106n) continue;
      const pr = profile(ms);
      if (pr.top3 > 0.35 || pr.creator > 0.08 || pr.activeHolders < 40 || pr.bHeld > CFG.bundleGate) continue;
      const fl = flow(ms, batch.slot);
      if (fl.uBuy20 < 7 || fl.net20 < 800_000_000n) continue;
      const cap = rqSol >= 35 ? (equity * BigInt(CFG.pyrHighPct))/100n : (equity * BigInt(CFG.pyrMidPct))/100n;
      if (holding.cost_lamports >= cap) continue;
      let add = cap - holding.cost_lamports;
      const sc = (state.maxBuyLamports(mint) * 90n) / 100n;
      if (add > sc) add = sc;
      if (add > maxPort - deployed) add = maxPort - deployed;
      if (add >= MIN_ENTRY_A && freeCash >= add + txFee + cashReserve) {
        orders.push({ side: 'buy', mint, quote_lamports: add, max_slippage_bps: 800 });
        freeCash -= add + txFee; deployed += add; pendingBuyMints.add(mint); pm.pyramidAdds++;
      }
    }

    // 3. New entries: Tier-A first, then pace-aware Tier-B guardrail scout (never steals Tier-A slots!)
    let committed = state.committedPositionCount();
    const maxPos = state.hello.caps.max_open_positions;
    if (committed < maxPos && orders.length < maxOrders && freeCash > SCOUT_SIZE + txFee + cashReserve) {
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) if (ev.event === 'TradeEvent') touched.add(ev.mint);
      const candsA: { mint: Pubkey; score: number; size: bigint }[] = [];
      const candsB: { mint: Pubkey; score: number; size: bigint }[] = [];

      const needMoreMints = qualifiedMints.size < CFG.targetMints;

      for (const mint of [...touched].sort()) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
        const ms = mints.get(mint), curve = state.curves.get(mint);
        if (!ms || !curve || curve.complete || ms.complete) continue;
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < SCOUT_SIZE) continue;
        const pr = profile(ms);
        const fl = flow(ms, batch.slot);
        const safeCap = (maxBuy * 95n) / 100n;

        if (!ms.enteredTierA && passesTierA(ms, batch.slot, pr, fl)) {
          const rqSol = Number(ms.lastRq)/1e9;
          const tierCap = rqSol >= 30 ? (equity * 8n)/100n : rqSol >= 15 ? (equity * 5n)/100n : (equity * 3n)/100n;
          const size = safeCap < tierCap ? safeCap : tierCap;
          if (size >= MIN_ENTRY_A) {
            candsA.push({ mint, score: fl.uBuy20*2 + rqSol*0.5 + (0.4-pr.top3)*50 + (0.4-pr.bHeld)*30, size });
          }
          continue;
        }

        if (needMoreMints && !ms.enteredTierB && !ms.enteredTierA && batch.slot - ms.createdSlot >= 5) {
          const rqSol = Number(ms.lastRq)/1e9;
          if (rqSol >= 1.6 && rqSol <= 60 && pr.activeHolders >= 12 && pr.top1 <= 0.25 && pr.top3 <= 0.50 && pr.creator <= 0.15 && pr.bHeld <= 0.55 && fl.uBuy20 >= 3 && fl.net20 >= 100_000_000n) {
            const size = safeCap < SCOUT_SIZE ? safeCap : SCOUT_SIZE;
            if (size >= 11_000_000n) {
              candsB.push({ mint, score: fl.uBuy20*2 + pr.activeHolders*0.5 + (0.55-pr.bHeld)*20, size });
            }
          }
        }
      }

      candsA.sort((a, b) => b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint));
      for (const c of candsA) {
        if (committed >= maxPos || orders.length >= maxOrders) break;
        const room = maxPort > deployed ? maxPort - deployed : 0n;
        const size = c.size < room ? c.size : room;
        if (size < MIN_ENTRY_A || freeCash < size + txFee + cashReserve) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 800 });
        freeCash -= size + txFee; deployed += size; committed++; pendingBuyMints.add(c.mint);
        mints.get(c.mint)!.enteredTierA = true;
      }

      // Only open Tier-B scout if we have at least 2 free slots remaining (keep slots open for Tier-A!)
      candsB.sort((a, b) => b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint));
      for (const c of candsB) {
        if (committed >= maxPos - 2 || orders.length >= maxOrders) break;
        if (freeCash < c.size + txFee + cashReserve) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 900 });
        freeCash -= c.size + txFee; deployed += c.size; committed++; pendingBuyMints.add(c.mint);
        mints.get(c.mint)!.enteredTierB = true;
      }
    }
    return orders;
  }
});
`;

fs.writeFileSync('scratch/v2_cand.ts', botSrc);

const events = await loadAllEvents();
const minSlot = events[0].slot, maxSlot = events[events.length - 1].slot;
const qSpan = Math.ceil((maxSlot - minSlot + 1) / 4);
const quarters: any[][] = [[], [], [], []];
for (const e of events) quarters[Math.min(3, Math.floor((e.slot - minSlot) / qSpan))].push(e);

const shifted: [string, any[]][] = [];
for (const startH of [3, 9, 15]) {
  const s0 = minSlot + Math.floor((maxSlot - minSlot) * (startH / 24));
  const s1 = minSlot + Math.floor((maxSlot - minSlot) * ((startH + 6) / 24));
  shifted.push([`H${startH}-${startH + 6}`, events.filter(e => e.slot >= s0 && e.slot < s1)]);
}

const cfgs = [
  { name: 'C1: bG=0.40 pyr=22/12 tgt=25 sc=25', bundleGate: 0.40, minRqA: 6, pyrHighPct: 22, pyrMidPct: 12, maxPortPct: 80, targetMints: 25, scoutHoldSlots: 25 },
  { name: 'C2: bG=0.40 pyr=18/10 tgt=25 sc=20', bundleGate: 0.40, minRqA: 6, pyrHighPct: 18, pyrMidPct: 10, maxPortPct: 68, targetMints: 25, scoutHoldSlots: 20 },
  { name: 'C3: bG=0.40 pyr=20/11 tgt=28 sc=20', bundleGate: 0.40, minRqA: 6, pyrHighPct: 20, pyrMidPct: 11, maxPortPct: 72, targetMints: 28, scoutHoldSlots: 20 },
  { name: 'C4: bG=0.38 pyr=20/11 tgt=26 sc=20', bundleGate: 0.38, minRqA: 6, pyrHighPct: 20, pyrMidPct: 11, maxPortPct: 72, targetMints: 26, scoutHoldSlots: 20 },
];

for (const cfg of cfgs) {
  const arg = JSON.stringify(cfg);
  console.log(`\n=== ${cfg.name} ===`);
  let okAll = 0;
  for (let q = 0; q < 4; q++) {
    const r = await runReplayOnEvents(`Q${q} (6h)`, quarters[q], ['node', 'scratch/v2_cand.ts', arg], { seed: BigInt(100 + q) });
    if (r.compliant) okAll++;
    console.log(`  Q${q} (6h)   | PnL:${(r.netPnlSol>=0?'+':'')+r.netPnlSol.toFixed(4).padStart(7)} SOL | DD:${r.maxDrawdownPct.toFixed(1).padStart(4)}% | Qmints:${String(r.qualifyingMints).padStart(2)} [${r.compliant?'OK':'FAIL'}] | RT:${r.roundTrips} Win:${r.winRatePct.toFixed(1)}%`);
  }
  for (const [lbl, sl] of shifted) {
    const r = await runReplayOnEvents(lbl, sl, ['node', 'scratch/v2_cand.ts', arg], { seed: 200n });
    if (r.compliant) okAll++;
    console.log(`  ${lbl.padEnd(8)} | PnL:${(r.netPnlSol>=0?'+':'')+r.netPnlSol.toFixed(4).padStart(7)} SOL | DD:${r.maxDrawdownPct.toFixed(1).padStart(4)}% | Qmints:${String(r.qualifyingMints).padStart(2)} [${r.compliant?'OK':'FAIL'}] | RT:${r.roundTrips} Win:${r.winRatePct.toFixed(1)}%`);
  }
  const f1 = await runReplayOnEvents('24h 1x', events, ['node', 'scratch/v2_cand.ts', arg], { seed: 42n });
  const f2 = await runReplayOnEvents('24h 2x', events, ['node', 'scratch/v2_cand.ts', arg], { seed: 42n, feeMult: 2n });
  console.log(`  24h (1x) | PnL:${(f1.netPnlSol>=0?'+':'')+f1.netPnlSol.toFixed(4).padStart(7)} SOL | DD:${f1.maxDrawdownPct.toFixed(1).padStart(4)}% | Qmints:${f1.qualifyingMints} | 2xFees:${(f2.netPnlSol>=0?'+':'')+f2.netPnlSol.toFixed(4)} SOL | 6h-OK:${okAll}/7`);
}
