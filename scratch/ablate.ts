import fs from 'node:fs';
import path from 'node:path';
import { loadAllEvents, runReplayOnEvents } from './sim_local.ts';

// Parameterized strategy runner for clean 1-by-1 ablation of V1 -> V2 changes
const template = `
import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type ChainEvent, type OrderInput, type Pubkey, type TradeEventRecord } from '../vendor/makefun-bot.ts';

const CFG = JSON.parse(process.argv[2]);
const ONE_SOL = LAMPORTS_PER_SOL;
const MIN_ENTRY_LAMPORTS = 20_000_000n;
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
  entrySlot: number; entryRq: bigint; lastBuySlot: number; lastBuyRq: bigint; peakRqSinceEntry: bigint;
  entryPrice: number; bestPriceSinceEntry: number; bestSlotSinceEntry: number; exiting: boolean; pyramidAdds: number; tier: 'A' | 'B';
}

const mints = new Map<Pubkey, MintState>();
const posMeta = new Map<Pubkey, PositionMeta>();
const pendingBuyMints = new Set<Pubkey>();
const pendingSellMints = new Set<Pubkey>();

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

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    pendingBuyMints.clear(); pendingSellMints.clear();
    for (const p of state.pending.values()) { if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint); else pendingSellMints.add(p.order.mint); }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const ms = mints.get(f.mint);
        const ex = posMeta.get(f.mint);
        if (!ex && ms) posMeta.set(f.mint, { entrySlot: f.slot, entryRq: ms.lastRq, lastBuySlot: f.slot, lastBuyRq: ms.lastRq, peakRqSinceEntry: ms.lastRq, entryPrice: ms.lastPrice, bestPriceSinceEntry: ms.lastPrice, bestSlotSinceEntry: f.slot, exiting: false, pyramidAdds: 0, tier: ms.enteredTierA ? 'A' : 'B' });
        else if (ex && ms) { ex.lastBuySlot = f.slot; ex.lastBuyRq = ms.lastRq; }
      }
    }
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const p0 = Number(ev.virtual_token_reserves) > 0 ? Number(ev.virtual_quote_reserves)/Number(ev.virtual_token_reserves) : 0;
        mints.set(ev.mint, { mint: ev.mint, createdSlot: ev.slot, creator: ev.creator, complete: false, lastTradeSlot: ev.slot, lastPrice: p0, peakPrice: p0, peakSlot: ev.slot, lastRq: 0n, peakRq: 0n, slot01RqMax: 0n, totalVolLamports: 0n, first2VolLamports: 0n, totalBuys: 0, smallBuys: 0, balances: new Map(), earlyBuyers: new Set(), recent: [], recentHead: 0, enteredTierA: false, enteredTierB: false });
      } else if (ev.event === 'TradeEvent') {
        let ms = mints.get(ev.mint);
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
      if (ms) {
        if (ms.lastPrice > pm.bestPriceSinceEntry) { pm.bestPriceSinceEntry = ms.lastPrice; pm.bestSlotSinceEntry = batch.slot; }
        if (ms.lastRq > pm.peakRqSinceEntry) pm.peakRqSinceEntry = ms.lastRq;
      }
    }
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    const heldMints = [...state.positions.keys()].sort();

    // Exits
    for (const mint of heldMints) {
      if (orders.length >= maxOrders || pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint), holding = state.positions.get(mint), ms = mints.get(mint), pm = posMeta.get(mint);
      if (!curve || curve.complete || !holding || !ms || !pm) continue;
      const held = batch.slot - pm.entrySlot, idle = batch.slot - ms.lastTradeSlot, rqSol = Number(ms.lastRq)/1e9;
      const fl = flow(ms, batch.slot);
      const mv = markVal(curve, holding.token_amount);
      let exit = pm.exiting || held >= 1500 || idle >= (rqSol >= 45 ? 180 : 90);
      if (!exit && held >= 15 && pm.entryRq > 0n && ms.lastRq * 100n < pm.entryRq * 52n && fl.net40 < -1_500_000_000n) exit = true;
      if (!exit && held >= 75 && batch.slot - pm.bestSlotSinceEntry >= (rqSol >= 45 ? 240 : 120) && fl.net40 <= 0n) exit = true;
      if (!exit && CFG.gradWallExit && Number(pm.peakRqSinceEntry)/1e9 >= 62 && rqSol <= Number(pm.peakRqSinceEntry)/1e9 - 14 && fl.net20 < -2_000_000_000n) exit = true;
      if (!exit && CFG.pyrProtect && holding.cost_lamports >= 400_000_000n && held >= 15) {
        if (mv * 100n < holding.cost_lamports * BigInt(CFG.pyrProtect) && fl.net40 < -1_500_000_000n) exit = true;
      }
      if (!exit && CFG.tierBQuickExit && pm.tier === 'B' && holding.cost_lamports < 100_000_000n && held >= 60 && rqSol < 8) exit = true;
      if (exit) {
        pm.exiting = true;
        if (state.freeCashLamports() >= txFee) { orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2500 }); pendingSellMints.add(mint); }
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

    // Pyramiding
    for (const mint of heldMints) {
      if (orders.length >= maxOrders || deployed >= maxPort) break;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint), holding = state.positions.get(mint), ms = mints.get(mint), pm = posMeta.get(mint);
      if (!curve || curve.complete || !holding || !ms || !pm || pm.exiting || pm.pyramidAdds >= CFG.maxPyrAdds) continue;
      const rqSol = Number(ms.lastRq)/1e9;
      if (rqSol < 18 || rqSol > 78) continue;
      if (CFG.pyrSpace && batch.slot - pm.lastBuySlot < CFG.pyrSpace) continue;
      const mv = markVal(curve, holding.token_amount);
      if (mv * 100n < holding.cost_lamports * 106n) continue;
      const pr = profile(ms);
      if (pr.top3 > 0.35 || pr.creator > 0.08 || pr.activeHolders < 40) continue;
      if (CFG.bundleGate && pr.bHeld > CFG.bundleGate) continue;
      const fl = flow(ms, batch.slot);
      if (fl.uBuy20 < 7 || fl.net20 < 800_000_000n) continue;
      const cap = rqSol >= 35 ? (equity * BigInt(CFG.pyrHighPct))/100n : (equity * BigInt(CFG.pyrMidPct))/100n;
      if (holding.cost_lamports >= cap) continue;
      let add = cap - holding.cost_lamports;
      const sc = (state.maxBuyLamports(mint) * 90n) / 100n;
      if (add > sc) add = sc;
      if (add > maxPort - deployed) add = maxPort - deployed;
      if (add >= MIN_ENTRY_LAMPORTS && freeCash >= add + txFee + cashReserve) {
        orders.push({ side: 'buy', mint, quote_lamports: add, max_slippage_bps: 800 });
        freeCash -= add + txFee; deployed += add; pendingBuyMints.add(mint); pm.pyramidAdds++; pm.lastBuySlot = batch.slot; pm.lastBuyRq = ms.lastRq; pm.tier = 'A';
      }
    }

    // Entries
    let committed = state.committedPositionCount();
    const maxPos = state.hello.caps.max_open_positions;
    if (committed < maxPos && orders.length < maxOrders && freeCash > MIN_ENTRY_LAMPORTS + txFee + cashReserve) {
      const touched = new Set<Pubkey>();
      for (const ev of batch.events) if (ev.event === 'TradeEvent') touched.add(ev.mint);
      const cands: { mint: Pubkey; score: number; size: bigint; tier: 'A' | 'B' }[] = [];
      for (const mint of [...touched].sort()) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
        const ms = mints.get(mint), curve = state.curves.get(mint);
        if (!ms || !curve || curve.complete || ms.complete) continue;
        const age = batch.slot - ms.createdSlot;
        if (age < 6) continue;
        const rqSol = Number(ms.lastRq)/1e9;
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < MIN_ENTRY_LAMPORTS) continue;
        const pr = profile(ms);
        const f2 = ms.totalVolLamports > 0n ? Number(ms.first2VolLamports)/Number(ms.totalVolLamports) : 1;
        if (ms.totalBuys >= 15 && ms.smallBuys / ms.totalBuys > 0.65) continue;
        if (CFG.bundleGate) {
          if (Number(ms.slot01RqMax)/1e9 >= 28 && pr.bHeld > CFG.bundleGate) continue;
          if (ms.earlyBuyers.size >= 11 && pr.bHeld > CFG.bundleGate) continue;
        }
        const fl = flow(ms, batch.slot);
        const safeCap = (maxBuy * 95n) / 100n;

        // Tier A
        if (!ms.enteredTierA && rqSol >= 6 && rqSol <= 78 && pr.activeHolders >= 28 && pr.top1 <= 0.16 && pr.top3 <= 0.36 && pr.creator <= 0.08 && f2 <= (rqSol >= 30 && pr.activeHolders >= 45 ? 0.45 : 0.35) && fl.uBuy20 >= (rqSol >= 25 ? 8 : 6) && fl.net20 >= (rqSol >= 25 ? 1_000_000_000n : 500_000_000n) && (!CFG.bundleGate || pr.bHeld <= CFG.bundleGate)) {
          const tierCap = rqSol >= 30 ? (equity * 8n)/100n : rqSol >= 15 ? (equity * 5n)/100n : (equity * 3n)/100n;
          const size = safeCap < tierCap ? safeCap : tierCap;
          if (size >= MIN_ENTRY_LAMPORTS) cands.push({ mint, score: 1000 + fl.uBuy20*2 + rqSol*0.5 + (0.4-pr.top3)*50, size, tier: 'A' });
          continue;
        }
        // Tier B
        if (CFG.tierB && !ms.enteredTierB && !ms.enteredTierA && committed < maxPos - 1 && rqSol >= 2.2 && rqSol < 15 && pr.activeHolders >= 18 && pr.top1 <= 0.18 && pr.top3 <= 0.42 && pr.creator <= 0.10 && f2 <= 0.42 && fl.uBuy20 >= 4 && fl.net20 >= 200_000_000n && (!CFG.bundleGate || pr.bHeld <= 0.45)) {
          const size = safeCap < 25_000_000n ? safeCap : 25_000_000n;
          if (size >= MIN_ENTRY_LAMPORTS) cands.push({ mint, score: fl.uBuy20*2 + pr.activeHolders*0.4, size, tier: 'B' });
        }
      }
      cands.sort((a, b) => b.score !== a.score ? b.score - a.score : a.mint.localeCompare(b.mint));
      for (const c of cands) {
        if (committed >= maxPos || orders.length >= maxOrders) break;
        const room = maxPort > deployed ? maxPort - deployed : 0n;
        const size = c.tier === 'B' ? c.size : (c.size < room ? c.size : room);
        if (size < MIN_ENTRY_LAMPORTS || freeCash < size + txFee + cashReserve) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 800 });
        freeCash -= size + txFee; deployed += size; committed++; pendingBuyMints.add(c.mint);
        const ms = mints.get(c.mint)!;
        if (c.tier === 'A') ms.enteredTierA = true; else ms.enteredTierB = true;
      }
    }
    return orders;
  }
});
`;

fs.writeFileSync('scratch/ablate_bot.ts', template);

const events = await loadAllEvents();
const minSlot = events[0].slot, maxSlot = events[events.length - 1].slot;
const qSpan = Math.ceil((maxSlot - minSlot + 1) / 4);
const quarters: any[][] = [[], [], [], []];
for (const e of events) quarters[Math.min(3, Math.floor((e.slot - minSlot) / qSpan))].push(e);
const s15 = minSlot + Math.floor((maxSlot - minSlot) * (15 / 24));
const s21 = minSlot + Math.floor((maxSlot - minSlot) * (21 / 24));
const h15_21 = events.filter(e => e.slot >= s15 && e.slot < s21);

const base = { bundleGate: 0, tierB: false, tierBQuickExit: false, gradWallExit: false, pyrProtect: 0, pyrSpace: 0, maxPyrAdds: 5, pyrHighPct: 22, pyrMidPct: 12, maxPortPct: 90 };

const configs: [string, any][] = [
  ['V1 baseline', { ...base }],
  ['+ bundleGate 0.40', { ...base, bundleGate: 0.40 }],
  ['+ bundleGate 0.35', { ...base, bundleGate: 0.35 }],
  ['+ bundleGate 0.45', { ...base, bundleGate: 0.45 }],
  ['+ bGate0.40 + pyrCap 15/9', { ...base, bundleGate: 0.40, pyrHighPct: 15, pyrMidPct: 9, maxPortPct: 60 }],
  ['+ bGate0.40 + pyrCap 18/10', { ...base, bundleGate: 0.40, pyrHighPct: 18, pyrMidPct: 10, maxPortPct: 65 }],
  ['+ bGate0.40 + gradWall', { ...base, bundleGate: 0.40, gradWallExit: true }],
  ['+ bGate0.40 + pyrProt70', { ...base, bundleGate: 0.40, pyrProtect: 70 }],
  ['+ bGate0.40 + tierB(noLock)', { ...base, bundleGate: 0.40, tierB: true, tierBQuickExit: true }],
  ['+ bGate0.40 + pyr15/9 + tierB', { ...base, bundleGate: 0.40, pyrHighPct: 15, pyrMidPct: 9, maxPortPct: 60, tierB: true, tierBQuickExit: true }],
  ['+ bGate0.45 + pyr16/10 + tierB', { ...base, bundleGate: 0.45, pyrHighPct: 16, pyrMidPct: 10, maxPortPct: 65, tierB: true, tierBQuickExit: true }],
];

for (const [name, cfg] of configs) {
  const arg = JSON.stringify(cfg);
  const qs = [];
  for (let q = 0; q < 4; q++) qs.push(await runReplayOnEvents(`Q${q}`, quarters[q], ['node', 'scratch/ablate_bot.ts', arg], { seed: BigInt(100 + q) }));
  const h15 = await runReplayOnEvents('H15', h15_21, ['node', 'scratch/ablate_bot.ts', arg], { seed: 215n });
  const full = await runReplayOnEvents('24h', events, ['node', 'scratch/ablate_bot.ts', arg], { seed: 42n });
  const qStr = qs.map((r, i) => `Q${i}:${(r.netPnlSol >= 0 ? '+' : '') + r.netPnlSol.toFixed(2)}(${r.qualifyingMints},dd${r.maxDrawdownPct.toFixed(0)}%)`).join(' ');
  console.log(`${name.padEnd(31)} | 24h:${(full.netPnlSol >= 0 ? '+' : '') + full.netPnlSol.toFixed(2).padStart(6)} dd${full.maxDrawdownPct.toFixed(0).padStart(2)}% H15:${(h15.netPnlSol >= 0 ? '+' : '') + h15.netPnlSol.toFixed(2).padStart(5)} | ${qStr}`);
}
