import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type ChainEvent,
  type OrderInput,
  type Pubkey,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quoteLamports: bigint;
  user: Pubkey;
}

interface MintState {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  complete: boolean;
  lastTradeSlot: number;
  lastPrice: number;
  peakPrice: number;
  peakSlot: number;
  lastRq: bigint;
  peakRq: bigint;
  totalVolLamports: bigint;
  first2VolLamports: bigint;
  totalBuys: number;
  smallBuys: number;
  balances: Map<Pubkey, bigint>;
  totalNetTokens: bigint;
  recent: RecentTrade[];
  recentHead: number;
  enteredBefore: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryRq: bigint;
  entryPrice: number;
  bestPriceSinceEntry: number;
  bestSlotSinceEntry: number;
  exiting: boolean;
  pyramidAdds: number;
}

interface ConcentrationMetrics {
  activeHolders: number;
  top1Share: number;
  top3Share: number;
  creatorShare: number;
}

interface FlowMetrics {
  uniqueBuyers20: number;
  netFlow20: bigint;
  netFlow40: bigint;
  buyCount20: number;
  sellCount20: number;
}

const ONE_SOL = LAMPORTS_PER_SOL;
const MIN_ENTRY_LAMPORTS = 20_000_000n; // 0.02 SOL safely clears 0.01 SOL round-trip guardrail
const SMALL_BUY_CUTOFF = 300_000_000n;  // 0.30 SOL

export class OrganicMomentumStrategy {
  private readonly mints = new Map<Pubkey, MintState>();
  private readonly posMeta = new Map<Pubkey, PositionMeta>();
  private readonly pendingBuyMints = new Set<Pubkey>();
  private readonly pendingSellMints = new Set<Pubkey>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.syncFillsAndPending(state, batch);
    this.ingestEvents(batch.events);
    this.syncPositions(state, batch.slot);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // 1. Evaluate exits first so freed cash/slots are prioritized cleanly
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (this.pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n) continue;

      const ms = this.mints.get(mint);
      const pm = this.posMeta.get(mint);
      if (!ms || !pm) continue;

      if (pm.exiting || this.shouldExit(ms, pm, batch.slot)) {
        pm.exiting = true;
        if (state.freeCashLamports() >= txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 2500,
          });
          this.pendingSellMints.add(mint);
        }
      }
    }

    // 2. Evaluate pyramiding into confirmed organic winners
    let freeCash = state.freeCashLamports() - BigInt(orders.length) * txFee;
    const cashReserve = txFee * 20n;
    const equity = this.estimateEquity(state);

    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (this.pendingBuyMints.has(mint) || this.pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const holding = state.positions.get(mint);
      const ms = this.mints.get(mint);
      const pm = this.posMeta.get(mint);
      if (!holding || !ms || !pm || pm.exiting) continue;

      const addLamports = this.computePyramidSize(state, ms, pm, holding.token_amount, holding.cost_lamports, equity, batch.slot);
      if (addLamports >= MIN_ENTRY_LAMPORTS && freeCash >= addLamports + txFee + cashReserve) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: addLamports,
          max_slippage_bps: 800,
        });
        freeCash -= addLamports + txFee;
        this.pendingBuyMints.add(mint);
        pm.pyramidAdds += 1;
      }
    }

    // 3. Evaluate fresh entries on mints that had activity in this slot
    let committed = state.committedPositionCount();
    const maxPos = state.hello.caps.max_open_positions;
    if (committed < maxPos && orders.length < maxOrders && freeCash > MIN_ENTRY_LAMPORTS + txFee + cashReserve) {
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'TradeEvent') touched.add(ev.mint);
      }

      const candidates: { mint: Pubkey; score: number; size: bigint }[] = [];
      for (const mint of [...touched].sort()) {
        if (state.positions.has(mint) || this.pendingBuyMints.has(mint) || this.pendingSellMints.has(mint)) continue;
        const ms = this.mints.get(mint);
        const curve = state.curves.get(mint);
        if (!ms || !curve || curve.complete || ms.complete) continue;
        if (ms.enteredBefore) continue;

        const evalRes = this.evaluateEntry(state, ms, batch.slot, equity);
        if (evalRes !== null) {
          candidates.push({ mint, score: evalRes.score, size: evalRes.size });
        }
      }

      // Deterministic ranking: higher score first, mint pubkey tie-breaker
      candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint)));

      for (const c of candidates) {
        if (committed >= maxPos || orders.length >= maxOrders) break;
        const size = c.size;
        if (size < MIN_ENTRY_LAMPORTS) continue;
        if (freeCash < size + txFee + cashReserve) continue;

        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: size,
          max_slippage_bps: 800,
        });
        freeCash -= size + txFee;
        committed += 1;
        this.pendingBuyMints.add(c.mint);
        const ms = this.mints.get(c.mint);
        if (ms) ms.enteredBefore = true;
      }
    }

    return orders;
  }

  private syncFillsAndPending(state: BotState, batch: Batch): void {
    this.pendingBuyMints.clear();
    this.pendingSellMints.clear();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') this.pendingBuyMints.add(p.order.mint);
      else this.pendingSellMints.add(p.order.mint);
    }

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const ms = this.mints.get(f.mint);
        if (!this.posMeta.has(f.mint) && ms) {
          this.posMeta.set(f.mint, {
            entrySlot: f.slot,
            entryRq: ms.lastRq,
            entryPrice: ms.lastPrice,
            bestPriceSinceEntry: ms.lastPrice,
            bestSlotSinceEntry: f.slot,
            exiting: false,
            pyramidAdds: 0,
          });
        }
      }
    }
  }

  private syncPositions(state: BotState, slot: number): void {
    for (const mint of [...this.posMeta.keys()]) {
      if (!state.positions.has(mint)) {
        this.posMeta.delete(mint);
        continue;
      }
      const pm = this.posMeta.get(mint)!;
      const ms = this.mints.get(mint);
      if (ms && ms.lastPrice > pm.bestPriceSinceEntry) {
        pm.bestPriceSinceEntry = ms.lastPrice;
        pm.bestSlotSinceEntry = slot;
      }
    }
    for (const mint of state.positions.keys()) {
      if (!this.posMeta.has(mint)) {
        const ms = this.mints.get(mint);
        this.posMeta.set(mint, {
          entrySlot: slot,
          entryRq: ms ? ms.lastRq : 0n,
          entryPrice: ms ? ms.lastPrice : 0,
          bestPriceSinceEntry: ms ? ms.lastPrice : 0,
          bestSlotSinceEntry: slot,
          exiting: false,
          pyramidAdds: 0,
        });
      }
    }
  }

  private ingestEvents(events: readonly ChainEvent[]): void {
    for (const ev of events) {
      if (ev.event === 'CreateEvent') {
        const vq = Number(ev.virtual_quote_reserves);
        const vt = Number(ev.virtual_token_reserves);
        const p0 = vt > 0 ? vq / vt : 0;
        this.mints.set(ev.mint, {
          mint: ev.mint,
          createdSlot: ev.slot,
          creator: ev.creator,
          complete: false,
          lastTradeSlot: ev.slot,
          lastPrice: p0,
          peakPrice: p0,
          peakSlot: ev.slot,
          lastRq: 0n,
          peakRq: 0n,
          totalVolLamports: 0n,
          first2VolLamports: 0n,
          totalBuys: 0,
          smallBuys: 0,
          balances: new Map<Pubkey, bigint>(),
          totalNetTokens: 0n,
          recent: [],
          recentHead: 0,
          enteredBefore: false,
        });
      } else if (ev.event === 'TradeEvent') {
        this.ingestTrade(ev);
      } else if (ev.event === 'CompleteEvent') {
        const ms = this.mints.get(ev.mint);
        if (ms) ms.complete = true;
      }
    }
  }

  private ingestTrade(ev: TradeEventRecord): void {
    let ms = this.mints.get(ev.mint);
    if (!ms) {
      ms = {
        mint: ev.mint,
        createdSlot: ev.slot,
        creator: ev.creator,
        complete: false,
        lastTradeSlot: ev.slot,
        lastPrice: 0,
        peakPrice: 0,
        peakSlot: ev.slot,
        lastRq: 0n,
        peakRq: 0n,
        totalVolLamports: 0n,
        first2VolLamports: 0n,
        totalBuys: 0,
        smallBuys: 0,
        balances: new Map<Pubkey, bigint>(),
        totalNetTokens: 0n,
        recent: [],
        recentHead: 0,
        enteredBefore: false,
      };
      this.mints.set(ev.mint, ms);
    }

    const q = BigInt(ev.quote_amount);
    const tok = BigInt(ev.token_amount);
    const rq = BigInt(ev.real_quote_reserves);
    const vq = Number(ev.virtual_quote_reserves);
    const vt = Number(ev.virtual_token_reserves);
    const price = vt > 0 ? vq / vt : ms.lastPrice;

    ms.lastTradeSlot = ev.slot;
    ms.lastPrice = price;
    ms.lastRq = rq;
    if (price > ms.peakPrice) {
      ms.peakPrice = price;
      ms.peakSlot = ev.slot;
    }
    if (rq > ms.peakRq) ms.peakRq = rq;

    ms.totalVolLamports += q;
    if (ev.slot <= ms.createdSlot + 2) ms.first2VolLamports += q;

    const prevBal = ms.balances.get(ev.user) ?? 0n;
    if (ev.is_buy) {
      ms.totalBuys += 1;
      if (q <= SMALL_BUY_CUTOFF) ms.smallBuys += 1;
      ms.balances.set(ev.user, prevBal + tok);
      ms.totalNetTokens += tok;
    } else {
      if (tok >= prevBal) {
        ms.balances.delete(ev.user);
        ms.totalNetTokens = ms.totalNetTokens > prevBal ? ms.totalNetTokens - prevBal : 0n;
      } else {
        ms.balances.set(ev.user, prevBal - tok);
        ms.totalNetTokens = ms.totalNetTokens > tok ? ms.totalNetTokens - tok : 0n;
      }
    }

    ms.recent.push({ slot: ev.slot, isBuy: ev.is_buy, quoteLamports: q, user: ev.user });
    this.pruneRecent(ms, ev.slot);
  }

  private pruneRecent(ms: MintState, currentSlot: number): void {
    const cutoff = currentSlot - 45;
    while (ms.recentHead < ms.recent.length && ms.recent[ms.recentHead].slot < cutoff) {
      ms.recentHead += 1;
    }
    if (ms.recentHead > 64 && ms.recentHead * 2 >= ms.recent.length) {
      ms.recent = ms.recent.slice(ms.recentHead);
      ms.recentHead = 0;
    }
  }

  private computeConcentration(ms: MintState): ConcentrationMetrics {
    let sum = 0n;
    let t1 = 0n;
    let t2 = 0n;
    let t3 = 0n;
    for (const v of ms.balances.values()) {
      if (v <= 0n) continue;
      sum += v;
      if (v > t1) {
        t3 = t2;
        t2 = t1;
        t1 = v;
      } else if (v > t2) {
        t3 = t2;
        t2 = v;
      } else if (v > t3) {
        t3 = v;
      }
    }
    if (sum <= 0n) {
      return { activeHolders: 0, top1Share: 1, top3Share: 1, creatorShare: 1 };
    }
    const sumNum = Number(sum);
    const creatorBal = ms.balances.get(ms.creator) ?? 0n;
    return {
      activeHolders: ms.balances.size,
      top1Share: Number(t1) / sumNum,
      top3Share: Number(t1 + t2 + t3) / sumNum,
      creatorShare: Number(creatorBal) / sumNum,
    };
  }

  private computeFlow(ms: MintState, currentSlot: number): FlowMetrics {
    this.pruneRecent(ms, currentSlot);
    const buyers20 = new Set<Pubkey>();
    let net20 = 0n;
    let net40 = 0n;
    let buys20 = 0;
    let sells20 = 0;
    for (let i = ms.recentHead; i < ms.recent.length; i++) {
      const r = ms.recent[i];
      const age = currentSlot - r.slot;
      if (age <= 40) {
        if (r.isBuy) net40 += r.quoteLamports;
        else net40 -= r.quoteLamports;
      }
      if (age <= 20) {
        if (r.isBuy) {
          net20 += r.quoteLamports;
          buys20 += 1;
          buyers20.add(r.user);
        } else {
          net20 -= r.quoteLamports;
          sells20 += 1;
        }
      }
    }
    return { uniqueBuyers20: buyers20.size, netFlow20: net20, netFlow40: net40, buyCount20: buys20, sellCount20: sells20 };
  }

  private evaluateEntry(state: BotState, ms: MintState, slot: number, equity: bigint): { score: number; size: bigint } | null {
    const age = slot - ms.createdSlot;
    if (age < 6) return null;

    const rqSol = Number(ms.lastRq) / 1e9;
    if (rqSol < 6.0 || rqSol > 78.0) return null;

    const maxBuy = state.maxBuyLamports(ms.mint);
    if (maxBuy < MIN_ENTRY_LAMPORTS) return null;

    const conc = this.computeConcentration(ms);
    if (conc.activeHolders < 28) return null;
    if (conc.top1Share > 0.16 || conc.top3Share > 0.36) return null;
    if (conc.creatorShare > 0.08) return null;

    const totalVol = Number(ms.totalVolLamports);
    const f2Share = totalVol > 0 ? Number(ms.first2VolLamports) / totalVol : 1;
    const maxF2 = rqSol >= 30 && conc.activeHolders >= 45 ? 0.45 : 0.35;
    if (f2Share > maxF2) return null;

    // Anti-bump-bot filter: avoid coins driven mostly by tiny micro-buys
    if (ms.totalBuys >= 15 && ms.smallBuys / ms.totalBuys > 0.65) return null;

    const flow = this.computeFlow(ms, slot);
    const minUBuy = rqSol >= 25 ? 8 : 6;
    const minNetFlow = rqSol >= 25 ? 1_000_000_000n : 500_000_000n;
    if (flow.uniqueBuyers20 < minUBuy) return null;
    if (flow.netFlow20 < minNetFlow) return null;

    // Size safely below 1% real reserve cap, scaled by reserve tier
    const safeCap = (maxBuy * 95n) / 100n;
    const tierCap = rqSol >= 30 ? (equity * 8n) / 100n : rqSol >= 15 ? (equity * 5n) / 100n : (equity * 3n) / 100n;
    const size = safeCap < tierCap ? safeCap : tierCap;
    if (size < MIN_ENTRY_LAMPORTS) return null;

    const score = flow.uniqueBuyers20 * 2.0 + rqSol * 0.5 + (0.4 - conc.top3Share) * 50.0;
    return { score, size };
  }

  private computePyramidSize(
    state: BotState,
    ms: MintState,
    pm: PositionMeta,
    heldTokens: bigint,
    costLamports: bigint,
    equity: bigint,
    slot: number,
  ): bigint {
    if (pm.pyramidAdds >= 5) return 0n;
    const rqSol = Number(ms.lastRq) / 1e9;
    if (rqSol < 18.0 || rqSol > 78.0) return 0n;

    const curve = state.curves.get(ms.mint);
    if (!curve || curve.virtual_token_reserves <= 0n) return 0n;
    const markValue = (heldTokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + heldTokens);
    // Only add when position is genuinely winning
    if (markValue * 100n < costLamports * 106n) return 0n;

    const conc = this.computeConcentration(ms);
    if (conc.top3Share > 0.35 || conc.creatorShare > 0.08 || conc.activeHolders < 40) return 0n;

    const flow = this.computeFlow(ms, slot);
    if (flow.uniqueBuyers20 < 7 || flow.netFlow20 < 800_000_000n) return 0n;

    const targetPosCap = rqSol >= 35 ? (equity * 22n) / 100n : (equity * 12n) / 100n;
    if (costLamports >= targetPosCap) return 0n;

    const room = targetPosCap - costLamports;
    const safeCap = (state.maxBuyLamports(ms.mint) * 90n) / 100n;
    return room < safeCap ? room : safeCap;
  }

  private shouldExit(ms: MintState, pm: PositionMeta, slot: number): boolean {
    const held = slot - pm.entrySlot;
    const idle = slot - ms.lastTradeSlot;
    const rqSol = Number(ms.lastRq) / 1e9;

    // 1. Hard time stop (~10 minutes)
    if (held >= 1500) return true;

    // 2. Stagnation / activity dried up
    const idleLimit = rqSol >= 45 ? 180 : 90;
    if (idle >= idleLimit) return true;

    const flow = this.computeFlow(ms, slot);

    // 3. Severe liquidity breakdown
    if (held >= 15 && pm.entryRq > 0n && ms.lastRq * 100n < pm.entryRq * 52n && flow.netFlow40 < -1_500_000_000n) {
      return true;
    }

    // 4. Momentum exhaustion: no new high and negative rolling flow
    const stallLimit = rqSol >= 45 ? 240 : 120;
    if (held >= 75 && slot - pm.bestSlotSinceEntry >= stallLimit && flow.netFlow40 <= 0n) {
      return true;
    }

    return false;
  }

  private estimateEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (!c || c.virtual_token_reserves <= 0n) continue;
      eq += (pos.token_amount * c.virtual_quote_reserves) / (c.virtual_token_reserves + pos.token_amount);
    }
    return eq > ONE_SOL ? eq : ONE_SOL;
  }
}
