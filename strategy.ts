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
  slot01RqMax: bigint;
  totalVolLamports: bigint;
  first2VolLamports: bigint;
  totalBuys: number;
  smallBuys: number;
  balances: Map<Pubkey, bigint>;
  earlyBuyers: Set<Pubkey>;
  recent: RecentTrade[];
  recentHead: number;
  filledTierA: boolean;
  filledTierB: boolean;
  skipTierA: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryRq: bigint;
  entryPrice: number;
  bestPriceSinceEntry: number;
  bestSlotSinceEntry: number;
  exiting: boolean;
  pyramidAdds: number;
  isTierA: boolean;
  toppedUpTierA: boolean;
}

interface HolderProfile {
  activeHolders: number;
  top1Share: number;
  top3Share: number;
  creatorShare: number;
  bundleHeldShare: number;
}

interface FlowMetrics {
  uniqueBuyers20: number;
  netFlow20: bigint;
  netFlow40: bigint;
  buyCount20: number;
  sellCount20: number;
}

const ONE_SOL = LAMPORTS_PER_SOL;
const MIN_ENTRY_A = 20_000_000n;       // 0.02 SOL minimum for Tier-A conviction entries
const SCOUT_TARGET = 13_000_000n;      // 0.013 SOL lightweight scout (> 0.01 SOL guardrail floor)
const SCOUT_MIN = 11_000_000n;         // 0.011 SOL minimum scout size
const QUALIFY_BUY_FLOOR = 10_000_000n; // 0.01 SOL competition round-trip threshold
const SMALL_BUY_CUTOFF = 300_000_000n; // 0.30 SOL threshold for micro-buy / bump-bot detection

const TARGET_QUALIFYING_MINTS = 28;
const PACE_HORIZON_SLOTS = 32_000;     // Comfortably clear 20-mint guardrail even in sparse 6h windows
const MAX_BUNDLE_HELD_A = 0.38;
const MAX_BUNDLE_HELD_B = 0.58;
const SCOUT_HOLD_SLOTS = 18;

export class OrganicMomentumStrategy {
  private readonly mints = new Map<Pubkey, MintState>();
  private readonly posMeta = new Map<Pubkey, PositionMeta>();
  private readonly pendingBuyMints = new Set<Pubkey>();
  private readonly pendingSellMints = new Set<Pubkey>();
  private readonly pendingBuyTier = new Map<string, 'A' | 'B'>();
  private readonly openBoughtLamports = new Map<Pubkey, bigint>();
  private readonly qualifiedMints = new Set<Pubkey>();
  private startSlot: number | null = null;
  private maxOpenPositions = 5;

  onHello(state: BotState): void {
    this.maxOpenPositions = state.hello.caps.max_open_positions;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot === null) this.startSlot = batch.slot;
    this.syncFillsAndPending(state, batch);
    this.ingestEvents(batch.events);
    this.syncPositions(state, batch.slot);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    let freeCash = state.freeCashLamports();
    const cashReserve = txFee * 20n;
    const equity = this.estimateEquity(state);
    let totalDeployed = this.totalDeployedLamports(state);
    const maxPortfolioDeployed = (equity * 72n) / 100n;

    // 1. Evaluate Tier-B -> Tier-A promotions (with full top-up) & position exits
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

      const fl = this.computeFlow(ms, batch.slot);

      // Promote a held Tier-B scout if it earns full Tier-A qualification
      if ((!pm.isTierA || !pm.toppedUpTierA) && !pm.exiting && !this.pendingBuyMints.has(mint) && !ms.skipTierA) {
        const prof = this.computeHolderProfile(ms);
        if (this.passesTierA(ms, batch.slot, prof, fl)) {
          if (!pm.isTierA) {
            pm.isTierA = true;
            pm.entrySlot = batch.slot;
            pm.entryRq = ms.lastRq;
            pm.bestPriceSinceEntry = ms.lastPrice;
            pm.bestSlotSinceEntry = batch.slot;
          }
          const topUp = this.computeTierAInitialSize(state, ms, equity);
          const portRoom = maxPortfolioDeployed > totalDeployed ? maxPortfolioDeployed - totalDeployed : 0n;
          const add = topUp < portRoom ? topUp : portRoom;
          if (add >= MIN_ENTRY_A && freeCash >= add + txFee + cashReserve) {
            const clientId = state.clientId();
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: add,
              max_slippage_bps: 800,
              client_id: clientId,
            });
            this.pendingBuyTier.set(clientId, 'A');
            freeCash -= add + txFee;
            totalDeployed += add;
            this.pendingBuyMints.add(mint);
          }
          continue;
        }
      }

      if (pm.exiting || this.shouldExit(ms, pm, fl, batch.slot)) {
        pm.exiting = true;
        if (freeCash >= txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 2500,
          });
          freeCash -= txFee;
          this.pendingSellMints.add(mint);
        }
      }
    }

    // 2. Pyramid into confirmed, bundle-clean Tier-A winners
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (totalDeployed >= maxPortfolioDeployed) break;
      if (this.pendingBuyMints.has(mint) || this.pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const holding = state.positions.get(mint);
      const ms = this.mints.get(mint);
      const pm = this.posMeta.get(mint);
      if (!holding || !ms || !pm || pm.exiting || !pm.isTierA) continue;

      const markValue = this.markPositionValue(curve, holding.token_amount);
      let addLamports = this.computePyramidSize(state, ms, pm, holding.cost_lamports, markValue, equity, batch.slot);
      const portRoom = maxPortfolioDeployed > totalDeployed ? maxPortfolioDeployed - totalDeployed : 0n;
      if (addLamports > portRoom) addLamports = portRoom;

      if (addLamports >= MIN_ENTRY_A && freeCash >= addLamports + txFee + cashReserve) {
        const clientId = state.clientId();
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: addLamports,
          max_slippage_bps: 800,
          client_id: clientId,
        });
        this.pendingBuyTier.set(clientId, 'A');
        freeCash -= addLamports + txFee;
        totalDeployed += addLamports;
        this.pendingBuyMints.add(mint);
        pm.pyramidAdds += 1;
      }
    }

    // 3. Evaluate fresh entries on active mints (Tier-A priority, then pace-lagged Tier-B scout)
    let committed = state.committedPositionCount();
    const maxPos = this.maxOpenPositions;
    if (committed < maxPos && orders.length < maxOrders && freeCash > SCOUT_MIN + txFee + cashReserve) {
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.event === 'TradeEvent') touched.add(ev.mint);
      }

      const candsA: { mint: Pubkey; score: number; size: bigint }[] = [];
      const candsB: { mint: Pubkey; score: number; size: bigint }[] = [];

      const needMoreMints = this.isBehindGuardrailPace(batch.slot);
      const activeTierBCount = this.countActiveTierB(state);

      for (const mint of [...touched].sort()) {
        if (state.positions.has(mint) || this.pendingBuyMints.has(mint) || this.pendingSellMints.has(mint)) continue;
        const ms = this.mints.get(mint);
        const curve = state.curves.get(mint);
        if (!ms || !curve || curve.complete || ms.complete) continue;
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < SCOUT_MIN) continue;

        const prof = this.computeHolderProfile(ms);
        const fl = this.computeFlow(ms, batch.slot);

        if (!ms.filledTierA && !ms.skipTierA && this.passesTierA(ms, batch.slot, prof, fl)) {
          const size = this.computeTierAInitialSize(state, ms, equity);
          if (size >= MIN_ENTRY_A) {
            const rqSol = Number(ms.lastRq) / 1e9;
            const score =
              fl.uniqueBuyers20 * 2.0 +
              rqSol * 0.5 +
              (0.4 - prof.top3Share) * 50.0 +
              (MAX_BUNDLE_HELD_A - prof.bundleHeldShare) * 35.0;
            candsA.push({ mint, score, size });
          }
          continue;
        }

        if (
          needMoreMints &&
          activeTierBCount === 0 &&
          !ms.filledTierB &&
          !ms.filledTierA &&
          this.passesTierB(ms, batch.slot, prof, fl)
        ) {
          const safeCap = (maxBuy * 95n) / 100n;
          const size = safeCap < SCOUT_TARGET ? safeCap : SCOUT_TARGET;
          if (size >= SCOUT_MIN) {
            const score = fl.uniqueBuyers20 * 2.0 + prof.activeHolders * 0.5 + (MAX_BUNDLE_HELD_B - prof.bundleHeldShare) * 20.0;
            candsB.push({ mint, score, size });
          }
        }
      }

      // Execute Tier-A candidates first
      candsA.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint)));
      for (const c of candsA) {
        if (committed >= maxPos || orders.length >= maxOrders) break;
        const portRoom = maxPortfolioDeployed > totalDeployed ? maxPortfolioDeployed - totalDeployed : 0n;
        const size = c.size < portRoom ? c.size : portRoom;
        if (size < MIN_ENTRY_A || freeCash < size + txFee + cashReserve) continue;

        const clientId = state.clientId();
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: size,
          max_slippage_bps: 800,
          client_id: clientId,
        });
        this.pendingBuyTier.set(clientId, 'A');
        freeCash -= size + txFee;
        totalDeployed += size;
        committed += 1;
        this.pendingBuyMints.add(c.mint);
      }

      // Execute at most 1 lightweight Tier-B scout ONLY when behind pace and >= 3 slots remain free
      if (needMoreMints && activeTierBCount === 0 && committed <= maxPos - 3 && orders.length < maxOrders && candsB.length > 0) {
        candsB.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint)));
        const topB = candsB[0];
        if (freeCash >= topB.size + txFee + cashReserve) {
          const clientId = state.clientId();
          orders.push({
            side: 'buy',
            mint: topB.mint,
            quote_lamports: topB.size,
            max_slippage_bps: 900,
            client_id: clientId,
          });
          this.pendingBuyTier.set(clientId, 'B');
          freeCash -= topB.size + txFee;
          totalDeployed += topB.size;
          committed += 1;
          this.pendingBuyMints.add(topB.mint);
        }
      }
    }

    return orders;
  }

  private isBehindGuardrailPace(slot: number): boolean {
    if (this.qualifiedMints.size >= TARGET_QUALIFYING_MINTS) return false;
    const elapsed = this.startSlot !== null ? Math.max(0, slot - this.startSlot) : 0;
    const expected = Math.floor((elapsed / PACE_HORIZON_SLOTS) * TARGET_QUALIFYING_MINTS) + 6;
    return this.qualifiedMints.size < expected;
  }

  private countActiveTierB(state: BotState): number {
    let count = 0;
    for (const [mint, pm] of this.posMeta) {
      if (!pm.isTierA && state.positions.has(mint)) count += 1;
    }
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && this.pendingBuyTier.get(p.order.client_id) === 'B') count += 1;
    }
    return count;
  }

  private syncFillsAndPending(state: BotState, batch: Batch): void {
    this.pendingBuyMints.clear();
    this.pendingSellMints.clear();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') this.pendingBuyMints.add(p.order.mint);
      else this.pendingSellMints.add(p.order.mint);
    }

    for (const f of batch.fills) {
      const orderTier = this.pendingBuyTier.get(f.client_id);
      this.pendingBuyTier.delete(f.client_id);

      if (f.status !== 'filled') {
        // Walk away on max_slippage (price spiked >8% in 2 slots); allow retry on random 2% tx failure
        if (f.side === 'buy' && f.status === 'rejected' && f.reason === 'max_slippage' && orderTier === 'A') {
          const ms = this.mints.get(f.mint);
          if (ms) ms.skipTierA = true;
        }
        continue;
      }

      if (f.side === 'buy') {
        const prev = this.openBoughtLamports.get(f.mint) ?? 0n;
        this.openBoughtLamports.set(f.mint, prev + BigInt(f.quote_lamports));
        const ms = this.mints.get(f.mint);
        const isA = orderTier !== 'B';
        if (ms) {
          if (isA) ms.filledTierA = true;
          else ms.filledTierB = true;
        }
        const existing = this.posMeta.get(f.mint);
        if (!existing && ms) {
          this.posMeta.set(f.mint, {
            entrySlot: f.slot,
            entryRq: ms.lastRq,
            entryPrice: ms.lastPrice,
            bestPriceSinceEntry: ms.lastPrice,
            bestSlotSinceEntry: f.slot,
            exiting: false,
            pyramidAdds: 0,
            isTierA: isA,
            toppedUpTierA: isA,
          });
        } else if (existing && isA) {
          existing.isTierA = true;
          existing.toppedUpTierA = true;
        }
      } else if (f.side === 'sell') {
        if (!state.positions.has(f.mint)) {
          const bought = this.openBoughtLamports.get(f.mint) ?? 0n;
          if (bought >= QUALIFY_BUY_FLOOR) this.qualifiedMints.add(f.mint);
          this.openBoughtLamports.delete(f.mint);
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
          isTierA: ms ? ms.filledTierA : true,
          toppedUpTierA: ms ? ms.filledTierA : true,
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
          slot01RqMax: 0n,
          totalVolLamports: 0n,
          first2VolLamports: 0n,
          totalBuys: 0,
          smallBuys: 0,
          balances: new Map<Pubkey, bigint>(),
          earlyBuyers: new Set<Pubkey>(),
          recent: [],
          recentHead: 0,
          filledTierA: false,
          filledTierB: false,
          skipTierA: false,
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
        slot01RqMax: 0n,
        totalVolLamports: 0n,
        first2VolLamports: 0n,
        totalBuys: 0,
        smallBuys: 0,
        balances: new Map<Pubkey, bigint>(),
        earlyBuyers: new Set<Pubkey>(),
        recent: [],
        recentHead: 0,
        filledTierA: false,
        filledTierB: false,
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
      if (ev.slot <= ms.createdSlot + 1) {
        ms.earlyBuyers.add(ev.user);
        if (rq > ms.slot01RqMax) ms.slot01RqMax = rq;
      }
    } else {
      if (tok >= prevBal) ms.balances.delete(ev.user);
      else ms.balances.set(ev.user, prevBal - tok);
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

  private computeHolderProfile(ms: MintState): HolderProfile {
    let sum = 0n;
    let t1 = 0n;
    let t2 = 0n;
    let t3 = 0n;
    let bundleSum = 0n;
    for (const [user, v] of ms.balances) {
      if (v <= 0n) continue;
      sum += v;
      if (ms.earlyBuyers.has(user)) bundleSum += v;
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
      return { activeHolders: 0, top1Share: 1, top3Share: 1, creatorShare: 1, bundleHeldShare: 1 };
    }
    const sumNum = Number(sum);
    const creatorBal = ms.balances.get(ms.creator) ?? 0n;
    return {
      activeHolders: ms.balances.size,
      top1Share: Number(t1) / sumNum,
      top3Share: Number(t1 + t2 + t3) / sumNum,
      creatorShare: Number(creatorBal) / sumNum,
      bundleHeldShare: Number(bundleSum) / sumNum,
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

  private passesTierA(ms: MintState, slot: number, prof: HolderProfile, fl: FlowMetrics): boolean {
    if (slot - ms.createdSlot < 6) return false;
    const rqSol = Number(ms.lastRq) / 1e9;
    if (rqSol < 6.0 || rqSol > 78.0) return false;

    if (prof.activeHolders < 28) return false;
    if (prof.top1Share > 0.16 || prof.top3Share > 0.36) return false;
    if (prof.creatorShare > 0.08) return false;

    // On-chain Sybil Jito-bundle overhang filter
    if (prof.bundleHeldShare > MAX_BUNDLE_HELD_A) return false;

    const totalVol = Number(ms.totalVolLamports);
    const f2Share = totalVol > 0 ? Number(ms.first2VolLamports) / totalVol : 1;
    const maxF2 = rqSol >= 30 && prof.activeHolders >= 45 ? 0.45 : 0.35;
    if (f2Share > maxF2) return false;

    // Anti-bump-bot filter
    if (ms.totalBuys >= 15 && ms.smallBuys / ms.totalBuys > 0.65) return false;

    const minUBuy = rqSol >= 25 ? 8 : 6;
    const minNetFlow = rqSol >= 25 ? 1_000_000_000n : 500_000_000n;
    if (fl.uniqueBuyers20 < minUBuy) return false;
    if (fl.netFlow20 < minNetFlow) return false;

    return true;
  }

  private passesTierB(ms: MintState, slot: number, prof: HolderProfile, fl: FlowMetrics): boolean {
    if (slot - ms.createdSlot < 5) return false;
    const rqSol = Number(ms.lastRq) / 1e9;
    // Strictly below Tier-A liquidity band so Tier-B never front-runs or interferes with Tier-A runners
    if (rqSol < 1.4 || rqSol >= 5.8) return false;
    if (prof.activeHolders < 8) return false;
    if (prof.top1Share > 0.30 || prof.top3Share > 0.60) return false;
    if (prof.creatorShare > 0.20) return false;
    if (prof.bundleHeldShare > MAX_BUNDLE_HELD_B) return false;
    if (ms.totalBuys >= 15 && ms.smallBuys / ms.totalBuys > 0.70) return false;
    if (fl.uniqueBuyers20 < 2 || fl.netFlow20 < 50_000_000n) return false;
    return true;
  }

  private computeTierAInitialSize(state: BotState, ms: MintState, equity: bigint): bigint {
    const maxBuy = state.maxBuyLamports(ms.mint);
    const safeCap = (maxBuy * 95n) / 100n;
    const rqSol = Number(ms.lastRq) / 1e9;
    const tierCap = rqSol >= 30 ? (equity * 8n) / 100n : rqSol >= 15 ? (equity * 5n) / 100n : (equity * 3n) / 100n;
    return safeCap < tierCap ? safeCap : tierCap;
  }

  private computePyramidSize(
    state: BotState,
    ms: MintState,
    pm: PositionMeta,
    costLamports: bigint,
    markValue: bigint,
    equity: bigint,
    slot: number,
  ): bigint {
    if (pm.pyramidAdds >= 5) return 0n;
    const rqSol = Number(ms.lastRq) / 1e9;
    if (rqSol < 18.0 || rqSol > 78.0) return 0n;

    if (markValue * 100n < costLamports * 106n) return 0n;

    const prof = this.computeHolderProfile(ms);
    if (prof.top3Share > 0.35 || prof.creatorShare > 0.08 || prof.activeHolders < 40 || prof.bundleHeldShare > MAX_BUNDLE_HELD_A) {
      return 0n;
    }

    const fl = this.computeFlow(ms, slot);
    if (fl.uniqueBuyers20 < 7 || fl.netFlow20 < 800_000_000n) return 0n;

    const targetPosCap = rqSol >= 35 ? (equity * 20n) / 100n : (equity * 11n) / 100n;
    if (costLamports >= targetPosCap) return 0n;

    const room = targetPosCap - costLamports;
    const safeCap = (state.maxBuyLamports(ms.mint) * 90n) / 100n;
    return room < safeCap ? room : safeCap;
  }

  private shouldExit(ms: MintState, pm: PositionMeta, fl: FlowMetrics, slot: number): boolean {
    const held = slot - pm.entrySlot;
    const idle = slot - ms.lastTradeSlot;
    const rqSol = Number(ms.lastRq) / 1e9;

    // Fast clean exit for non-promoted Tier-B scouts (unless actively climbing into Tier-A)
    if (!pm.isTierA) {
      if (rqSol >= 4.5 && fl.netFlow20 > 200_000_000n && held < 50) return false;
      if (held >= SCOUT_HOLD_SLOTS || idle >= 20) return true;
      if (held >= 6 && fl.netFlow20 < -250_000_000n) return true;
      return false;
    }

    // 1. Hard time stop (~10 minutes)
    if (held >= 1500) return true;

    // 2. Stagnation / dead tape
    const idleLimit = rqSol >= 45 ? 180 : 90;
    if (idle >= idleLimit) return true;

    // 3. Severe liquidity breakdown
    if (held >= 15 && pm.entryRq > 0n && ms.lastRq * 100n < pm.entryRq * 52n && fl.netFlow40 < -1_500_000_000n) {
      return true;
    }

    // 4. Momentum exhaustion: no new high and negative rolling flow
    const stallLimit = rqSol >= 45 ? 240 : 120;
    if (held >= 75 && slot - pm.bestSlotSinceEntry >= stallLimit && fl.netFlow40 <= 0n) {
      return true;
    }

    return false;
  }

  private markPositionValue(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }, tokens: bigint): bigint {
    if (curve.virtual_token_reserves <= 0n || tokens <= 0n) return 0n;
    return (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
  }

  private totalDeployedLamports(state: BotState): bigint {
    let sum = 0n;
    for (const pos of state.positions.values()) sum += pos.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') sum += BigInt(p.order.quote_lamports);
    }
    return sum;
  }

  private estimateEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (!c) continue;
      eq += this.markPositionValue(c, pos.token_amount);
    }
    return eq > ONE_SOL ? eq : ONE_SOL;
  }
}
