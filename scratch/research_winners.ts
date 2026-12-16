import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

const dataDir = path.resolve('kit/dataset/events');
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();
const eventsByMint = new Map<string, any[]>();
let minSlot = Infinity, maxSlot = -Infinity;

for (const file of files) {
  const stream = fs.createReadStream(path.join(dataDir, file)).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const ev = JSON.parse(line);
    if (ev.slot < minSlot) minSlot = ev.slot;
    if (ev.slot > maxSlot) maxSlot = ev.slot;
    let arr = eventsByMint.get(ev.mint);
    if (!arr) { arr = []; eventsByMint.set(ev.mint, arr); }
    arr.push(ev);
  }
}

const span = maxSlot - minSlot + 1;
const qSize = Math.ceil(span / 4);
const quarterOf = (slot: number) => Math.min(3, Math.floor((slot - minSlot) / qSize));

function priceAt(pts: any[], targetSlot: number): any | null {
  let lo = 0, hi = pts.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (pts[m].slot <= targetSlot) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans >= 0 ? pts[ans] : null;
}

// Inspect ALL coins that ever reach rq >= 5 SOL:
// At every 20-slot checkpoint where rq >= 5, compute rich features & forward 150-slot return,
// then compute mean feature values for winners vs losers AND single-feature decile returns!
interface Row {
  mint: string;
  q: number;
  slot: number;
  rq: number;
  age: number;
  holders: number;
  top1: number;
  top3: number;
  creatorShare: number;
  dustBuyShare: number;   // buys < 0.05 SOL
  midBuyShare: number;    // buys 0.2 .. 2.0 SOL
  medBuySol: number;
  recBuys20: number;
  recSells20: number;
  recUBuy20: number;
  recUSell20: number;
  recNetSol20: number;
  recBuySol20: number;
  recSellSol20: number;
  recMidBuys20: number;   // buys 0.2..3 SOL in last 20 slots
  holderGrowth30: number;
  rqGrowth30: number;
  ddFromPeak: number;
  priceRet30: number;
  isHolderReward: number;
  buyExactShare: number;
  ret50: number;
  ret150: number;
  ret300: number;
  grad: number;
}

const rows: Row[] = [];
for (const [mint, evs] of eventsByMint) {
  let createdSlot = evs[0].slot, creator = '', completedSlot: number | null = null, isHolderReward = 0;
  const pts: any[] = [];
  for (const ev of evs) {
    if (ev.event === 'CreateEvent') { createdSlot = ev.slot; creator = ev.creator; isHolderReward = ev.is_holder_reward ? 1 : 0; }
    else if (ev.event === 'TradeEvent') {
      const rq = Number(ev.real_quote_reserves) / 1e9;
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      pts.push({ slot: ev.slot, rq, price: vq / vt, isBuy: ev.is_buy, qSol: Number(ev.quote_amount) / 1e9, tok: Number(ev.token_amount), user: ev.user, ix: ev.ix_name });
    } else if (ev.event === 'CompleteEvent') completedSlot = ev.slot;
  }
  const bal = new Map<string, number>();
  const buySizes: number[] = [];
  let totalBuys = 0, dustBuys = 0, midBuys = 0, exactBuys = 0;
  let peakPrice = 0;
  let lastSampleSlot = -10000;
  const hist: { slot: number; h: number; rq: number; price: number }[] = [];

  let left20 = 0;
  const recUB = new Map<string, number>();
  const recUS = new Map<string, number>();
  let recBuys = 0, recSells = 0, recBuySol = 0, recSellSol = 0, recMidBuys = 0;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.price > peakPrice) peakPrice = p.price;
    if (p.isBuy) {
      bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
      totalBuys++;
      buySizes.push(p.qSol);
      if (p.qSol < 0.05) dustBuys++;
      if (p.qSol >= 0.2 && p.qSol <= 2.5) midBuys++;
      if (p.ix === 'buy_exact_quote_in' || p.ix === 'buy_exact_sol_in') exactBuys++;
      recBuys++; recBuySol += p.qSol;
      if (p.qSol >= 0.2 && p.qSol <= 3.0) recMidBuys++;
      recUB.set(p.user, (recUB.get(p.user) ?? 0) + 1);
    } else {
      const nb = (bal.get(p.user) ?? 0) - p.tok;
      if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
      recSells++; recSellSol += p.qSol;
      recUS.set(p.user, (recUS.get(p.user) ?? 0) + 1);
    }
    while (left20 <= i && p.slot - pts[left20].slot > 20) {
      const lp = pts[left20];
      if (lp.isBuy) {
        recBuys--; recBuySol -= lp.qSol;
        if (lp.qSol >= 0.2 && lp.qSol <= 3.0) recMidBuys--;
        const c = (recUB.get(lp.user) ?? 1) - 1;
        if (c <= 0) recUB.delete(lp.user); else recUB.set(lp.user, c);
      } else {
        recSells--; recSellSol -= lp.qSol;
        const c = (recUS.get(lp.user) ?? 1) - 1;
        if (c <= 0) recUS.delete(lp.user); else recUS.set(lp.user, c);
      }
      left20++;
    }
    hist.push({ slot: p.slot, h: bal.size, rq: p.rq, price: p.price });

    // Sample at most once every 25 slots when rq >= 5 and activity exists
    if (p.rq < 5 || p.rq > 80 || p.slot - lastSampleSlot < 25) continue;
    if (completedSlot !== null && completedSlot <= p.slot + 2) break;
    const entry = priceAt(pts, p.slot + 2);
    if (!entry || entry.price <= 0) continue;
    lastSampleSlot = p.slot;

    let sum = 0, t1 = 0, t2 = 0, t3 = 0;
    for (const v of bal.values()) {
      sum += v;
      if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
      else if (v > t2) { t3 = t2; t2 = v; }
      else if (v > t3) { t3 = v; }
    }
    if (sum <= 0) continue;

    let prev = hist[0];
    for (let k = hist.length - 1; k >= 0; k--) {
      if (p.slot - hist[k].slot >= 30) { prev = hist[k]; break; }
    }
    const retAt = (h: number) => {
      const t = completedSlot !== null ? Math.min(p.slot + 2 + h, completedSlot) : p.slot + 2 + h;
      const ex = priceAt(pts, t);
      return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
    };

    const sortedB = [...buySizes].sort((a, b) => a - b);
    const medB = sortedB[Math.floor(sortedB.length / 2)] ?? 0;

    rows.push({
      mint, q: quarterOf(p.slot), slot: p.slot, rq: p.rq, age: p.slot - createdSlot,
      holders: bal.size, top1: t1 / sum, top3: (t1 + t2 + t3) / sum,
      creatorShare: (bal.get(creator) ?? 0) / sum,
      dustBuyShare: dustBuys / Math.max(1, totalBuys),
      midBuyShare: midBuys / Math.max(1, totalBuys),
      medBuySol: medB,
      recBuys20: recBuys, recSells20: recSells,
      recUBuy20: recUB.size, recUSell20: recUS.size,
      recNetSol20: recBuySol - recSellSol,
      recBuySol20: recBuySol, recSellSol20: recSellSol,
      recMidBuys20: recMidBuys,
      holderGrowth30: bal.size - prev.h,
      rqGrowth30: p.rq - prev.rq,
      ddFromPeak: 1 - p.price / peakPrice,
      priceRet30: prev.price > 0 ? p.price / prev.price - 1 : 0,
      isHolderReward,
      buyExactShare: exactBuys / Math.max(1, totalBuys),
      ret50: retAt(50), ret150: retAt(150), ret300: retAt(300),
      grad: completedSlot !== null ? 1 : 0,
    });
  }
}

console.log(`Total checkpoint rows (rq>=5, step 25s): ${rows.length}`);
const featNames: (keyof Row)[] = [
  'rq', 'age', 'holders', 'top1', 'top3', 'creatorShare',
  'dustBuyShare', 'midBuyShare', 'medBuySol',
  'recBuys20', 'recSells20', 'recUBuy20', 'recUSell20',
  'recNetSol20', 'recBuySol20', 'recSellSol20', 'recMidBuys20',
  'holderGrowth30', 'rqGrowth30', 'ddFromPeak', 'priceRet30', 'isHolderReward', 'buyExactShare'
];

// For each feature, print Top-10% bucket and Bottom-10% bucket mean ret150 & ret300 AND quarter consistency!
console.log('\n=== SINGLE-FEATURE TOP-10% vs BOTTOM-10% FORWARD NET RETURN (ret150 & ret300) ===');
for (const f of featNames) {
  const sorted = [...rows].sort((a, b) => (a[f] as number) - (b[f] as number));
  const k = Math.floor(sorted.length * 0.10);
  const bot = sorted.slice(0, k);
  const top = sorted.slice(sorted.length - k);
  const stats = (arr: Row[]) => {
    const r150 = arr.reduce((s, r) => s + r.ret150, 0) / arr.length * 100;
    const r300 = arr.reduce((s, r) => s + r.ret300, 0) / arr.length * 100;
    const qPos = [0, 1, 2, 3].filter(q => {
      const sq = arr.filter(r => r.q === q);
      return sq.length > 0 && sq.reduce((s, r) => s + r.ret150, 0) / sq.length > 0;
    }).length;
    return `${r150 >= 0 ? '+' : ''}${r150.toFixed(1)}%/${r300 >= 0 ? '+' : ''}${r300.toFixed(1)}%(q+=${qPos})`;
  };
  const bCut = (bot[bot.length - 1][f] as number).toFixed(2);
  const tCut = (top[0][f] as number).toFixed(2);
  console.log(`${String(f).padEnd(16)} | BOT10 (<=${bCut.padStart(6)}): ${stats(bot).padEnd(22)} | TOP10 (>=${tCut.padStart(6)}): ${stats(top)}`);
}
