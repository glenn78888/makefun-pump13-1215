import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

interface Ev {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  slot: number;
  mint: string;
  block_time: number | null;
  is_buy?: boolean;
  quote_amount?: string;
  token_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
  real_token_reserves?: string;
  user?: string;
  creator?: string;
}

const dataDir = path.resolve('kit/dataset/events');
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();

const eventsByMint = new Map<string, Ev[]>();
let minSlot = Infinity;
let maxSlot = -Infinity;

for (const file of files) {
  const stream = fs.createReadStream(path.join(dataDir, file)).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const ev: Ev = JSON.parse(line);
    if (ev.slot < minSlot) minSlot = ev.slot;
    if (ev.slot > maxSlot) maxSlot = ev.slot;
    let arr = eventsByMint.get(ev.mint);
    if (!arr) {
      arr = [];
      eventsByMint.set(ev.mint, arr);
    }
    arr.push(ev);
  }
}

const span = maxSlot - minSlot + 1;
const qSize = Math.ceil(span / 4);
const quarterOf = (slot: number) => Math.min(3, Math.floor((slot - minSlot) / qSize));

// Helper: find post-trade price at or before targetSlot (taking last trade in targetSlot)
interface PricePoint {
  slot: number;
  rq: number; // SOL
  vq: number;
  vt: number;
  price: number;
  isBuy: boolean;
  qSol: number;
  user: string;
  completed?: boolean;
}

interface MintSeries {
  mint: string;
  createdSlot: number;
  creator: string;
  completedSlot: number | null;
  points: PricePoint[];
}

const seriesList: MintSeries[] = [];

for (const [mint, evs] of eventsByMint) {
  let createdSlot = evs[0].slot;
  let creator = '';
  let completedSlot: number | null = null;
  const points: PricePoint[] = [];
  for (const ev of evs) {
    if (ev.event === 'CreateEvent') {
      createdSlot = ev.slot;
      creator = ev.creator ?? '';
    } else if (ev.event === 'TradeEvent') {
      const rq = Number(ev.real_quote_reserves) / 1e9;
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      const price = vt > 0 ? vq / vt : 0;
      points.push({
        slot: ev.slot,
        rq,
        vq,
        vt,
        price,
        isBuy: !!ev.is_buy,
        qSol: Number(ev.quote_amount) / 1e9,
        user: ev.user ?? '',
      });
    } else if (ev.event === 'CompleteEvent') {
      completedSlot = ev.slot;
    }
  }
  if (points.length > 0) {
    seriesList.push({ mint, createdSlot, creator, completedSlot, points });
  }
}

function priceAtSlot(points: PricePoint[], targetSlot: number): PricePoint | null {
  // binary search for last point with slot <= targetSlot
  let lo = 0, hi = points.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].slot <= targetSlot) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? points[ans] : null;
}

// 1. Analyze Graduation probability & returns when crossing rq thresholds (5, 10, 15, 20, 30, 40, 50, 60, 70 SOL)
console.log('=== 1. FIRST CROSSING OF REAL QUOTE RESERVE THRESHOLDS (entry at s+2, exit at H slots or complete) ===');
const thresholds = [2, 5, 10, 15, 20, 30, 40, 50, 60, 70];
for (const th of thresholds) {
  const stats = { n: 0, grad: 0, r10: [] as number[], r30: [] as number[], r100: [] as number[], r300: [] as number[], rEnd: [] as number[], qSum: [0, 0, 0, 0], qCnt: [0, 0, 0, 0] };
  for (const ms of seriesList) {
    let hitIdx = -1;
    for (let i = 0; i < ms.points.length; i++) {
      if (ms.points[i].rq >= th) {
        hitIdx = i;
        break;
      }
    }
    if (hitIdx < 0) continue;
    const hitSlot = ms.points[hitIdx].slot;
    if (ms.completedSlot !== null && ms.completedSlot <= hitSlot + 2) continue;
    const entry = priceAtSlot(ms.points, hitSlot + 2);
    if (!entry || entry.price <= 0) continue;
    stats.n++;
    if (ms.completedSlot !== null) stats.grad++;

    const retAt = (h: number) => {
      const target = ms.completedSlot !== null ? Math.min(hitSlot + 2 + h, ms.completedSlot) : hitSlot + 2 + h;
      const ex = priceAtSlot(ms.points, target);
      if (!ex) return 0;
      return ex.price / entry.price - 1 - 0.0252; // net of ~2.52% fees
    };
    stats.r10.push(retAt(10));
    stats.r30.push(retAt(30));
    stats.r100.push(retAt(100));
    stats.r300.push(retAt(300));
    const endRet = retAt(100000);
    stats.rEnd.push(endRet);
    const q = quarterOf(hitSlot);
    stats.qSum[q] += retAt(100);
    stats.qCnt[q]++;
  }
  const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : 'N/A';
  const qStr = stats.qCnt.map((c, i) => `Q${i}:${c ? (stats.qSum[i] / c * 100).toFixed(1) + '%' : '-'} (${c})`).join(' ');
  console.log(`RQ>=${String(th).padStart(2)} SOL | n=${String(stats.n).padStart(3)} grad=${(stats.grad/Math.max(1,stats.n)*100).toFixed(1)}% | net +10s:${avg(stats.r10)} +30s:${avg(stats.r30)} +100s:${avg(stats.r100)} +300s:${avg(stats.r300)} end:${avg(stats.rEnd)} | 100s by Q: ${qStr}`);
}

// 2. Analyze sharp dips (pullbacks) on established coins (rq >= 5, 10, 15, 20 SOL)
console.log('\n=== 2. SHARP PULLBACK / MEAN REVERSION ANALYSIS ===');
for (const minPeakRq of [5, 10, 15, 25]) {
  for (const dropPct of [0.15, 0.25, 0.35, 0.50]) {
    const r10: number[] = [], r30: number[] = [], r100: number[] = [], r300: number[] = [];
    const qSum = [0, 0, 0, 0], qCnt = [0, 0, 0, 0];
    for (const ms of seriesList) {
      let peakPrice = 0;
      let peakRq = 0;
      let lastTriggerSlot = -10000;
      const seenBuyers = new Set<string>();
      for (let i = 0; i < ms.points.length; i++) {
        const p = ms.points[i];
        if (p.isBuy) seenBuyers.add(p.user);
        if (p.price > peakPrice) peakPrice = p.price;
        if (p.rq > peakRq) peakRq = p.rq;
        if (peakRq >= minPeakRq && p.rq >= 2 && p.slot - lastTriggerSlot >= 150 && seenBuyers.size >= 15) {
          const dd = 1 - p.price / peakPrice;
          if (dd >= dropPct && !p.isBuy) {
            if (ms.completedSlot !== null && ms.completedSlot <= p.slot + 2) break;
            const entry = priceAtSlot(ms.points, p.slot + 2);
            if (!entry || entry.price <= 0) continue;
            lastTriggerSlot = p.slot;
            const retAt = (h: number) => {
              const target = ms.completedSlot !== null ? Math.min(p.slot + 2 + h, ms.completedSlot) : p.slot + 2 + h;
              const ex = priceAtSlot(ms.points, target);
              return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
            };
            const v10 = retAt(10), v30 = retAt(30), v100 = retAt(100), v300 = retAt(300);
            r10.push(v10); r30.push(v30); r100.push(v100); r300.push(v300);
            const q = quarterOf(p.slot);
            qSum[q] += v30; qCnt[q]++;
          }
        }
      }
    }
    const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : 'N/A';
    const qStr = qCnt.map((c, i) => `Q${i}:${c ? (qSum[i] / c * 100).toFixed(1) + '%' : '-'}(${c})`).join(' ');
    console.log(`peak>=${String(minPeakRq).padStart(2)} dd>=${(dropPct*100).toFixed(0)}% | n=${String(r30.length).padStart(4)} | +10s:${avg(r10)} +30s:${avg(r30)} +100s:${avg(r100)} +300s:${avg(r300)} | 30s Q: ${qStr}`);
  }
}

// 3. Analyze Single-Slot Large Sell (whale dump) bounce vs Large Buy (whale pump) continuation!
console.log('\n=== 3. SINGLE BIG TRADE IMPACT: BIG SELL vs BIG BUY (net of 2.52% fee, entry s+2) ===');
for (const side of ['BIG_SELL', 'BIG_BUY']) {
  for (const minQSol of [1, 2, 3, 5]) {
    for (const minRqAfter of [3, 10, 20]) {
      const r5: number[] = [], r15: number[] = [], r50: number[] = [], r150: number[] = [];
      const qSum = [0, 0, 0, 0], qCnt = [0, 0, 0, 0];
      for (const ms of seriesList) {
        let lastTrig = -10000;
        const users = new Set<string>();
        for (let i = 0; i < ms.points.length; i++) {
          const p = ms.points[i];
          users.add(p.user);
          const matchSide = side === 'BIG_BUY' ? p.isBuy : !p.isBuy;
          if (!matchSide) continue;
          if (p.qSol >= minQSol && p.rq >= minRqAfter && users.size >= 10 && p.slot - lastTrig >= 50) {
            if (ms.completedSlot !== null && ms.completedSlot <= p.slot + 2) break;
            const entry = priceAtSlot(ms.points, p.slot + 2);
            if (!entry || entry.price <= 0) continue;
            lastTrig = p.slot;
            const retAt = (h: number) => {
              const target = ms.completedSlot !== null ? Math.min(p.slot + 2 + h, ms.completedSlot) : p.slot + 2 + h;
              const ex = priceAtSlot(ms.points, target);
              return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
            };
            const v5 = retAt(5), v15 = retAt(15), v50 = retAt(50), v150 = retAt(150);
            r5.push(v5); r15.push(v15); r50.push(v50); r150.push(v150);
            const q = quarterOf(p.slot);
            qSum[q] += v50; qCnt[q]++;
          }
        }
      }
      const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : 'N/A';
      const qStr = qCnt.map((c, i) => `Q${i}:${c ? (qSum[i] / c * 100).toFixed(1) + '%' : '-'}(${c})`).join(' ');
      console.log(`${side} >=${minQSol}SOL rq>=${String(minRqAfter).padStart(2)} | n=${String(r50.length).padStart(4)} | +5s:${avg(r5)} +15s:${avg(r15)} +50s:${avg(r50)} +150s:${avg(r150)} | 50s Q: ${qStr}`);
    }
  }
}

// 4. Analyze Unique Buyer Burst (organic momentum: many distinct buyers in short window)
console.log('\n=== 4. UNIQUE BUYER BURST (distinct buyers in last W slots) ===');
for (const winSlots of [10, 25, 50]) {
  for (const minUniqueBuyers of [6, 10, 15, 20]) {
    for (const minRq of [5, 15, 30]) {
      const r15: number[] = [], r50: number[] = [], r150: number[] = [], r400: number[] = [];
      const qSum = [0, 0, 0, 0], qCnt = [0, 0, 0, 0];
      for (const ms of seriesList) {
        let lastTrig = -10000;
        let left = 0;
        const buyerCounts = new Map<string, number>();
        let netFlow = 0;
        for (let i = 0; i < ms.points.length; i++) {
          const p = ms.points[i];
          if (p.isBuy) {
            buyerCounts.set(p.user, (buyerCounts.get(p.user) ?? 0) + 1);
            netFlow += p.qSol;
          } else {
            netFlow -= p.qSol;
          }
          while (left <= i && p.slot - ms.points[left].slot > winSlots) {
            const lp = ms.points[left];
            if (lp.isBuy) {
              const c = (buyerCounts.get(lp.user) ?? 1) - 1;
              if (c <= 0) buyerCounts.delete(lp.user);
              else buyerCounts.set(lp.user, c);
              netFlow -= lp.qSol;
            } else {
              netFlow += lp.qSol;
            }
            left++;
          }
          if (buyerCounts.size >= minUniqueBuyers && netFlow > 1.0 && p.rq >= minRq && p.slot - lastTrig >= 100) {
            if (ms.completedSlot !== null && ms.completedSlot <= p.slot + 2) break;
            const entry = priceAtSlot(ms.points, p.slot + 2);
            if (!entry || entry.price <= 0) continue;
            lastTrig = p.slot;
            const retAt = (h: number) => {
              const target = ms.completedSlot !== null ? Math.min(p.slot + 2 + h, ms.completedSlot) : p.slot + 2 + h;
              const ex = priceAtSlot(ms.points, target);
              return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
            };
            r15.push(retAt(15)); r50.push(retAt(50)); r150.push(retAt(150)); r400.push(retAt(400));
            const q = quarterOf(p.slot);
            qSum[q] += retAt(150); qCnt[q]++;
          }
        }
      }
      if (r150.length < 10) continue;
      const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : 'N/A';
      const qStr = qCnt.map((c, i) => `Q${i}:${c ? (qSum[i] / c * 100).toFixed(1) + '%' : '-'}(${c})`).join(' ');
      console.log(`W=${String(winSlots).padStart(2)} uBuy>=${String(minUniqueBuyers).padStart(2)} rq>=${String(minRq).padStart(2)} | n=${String(r150.length).padStart(3)} | +15s:${avg(r15)} +50s:${avg(r50)} +150s:${avg(r150)} +400s:${avg(r400)} | 150s Q: ${qStr}`);
    }
  }
}
