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
  name?: string;
  symbol?: string;
  ix_name?: string;
}

const dataDir = path.resolve('kit/dataset/events');
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();

const eventsByMint = new Map<string, Ev[]>();
let minSlot = Infinity, maxSlot = -Infinity;

for (const file of files) {
  const stream = fs.createReadStream(path.join(dataDir, file)).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const ev: Ev = JSON.parse(line);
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

interface Pt {
  slot: number;
  rq: number;
  vq: number;
  vt: number;
  price: number;
  isBuy: boolean;
  qSol: number;
  tok: number;
  user: string;
}

interface MintInfo {
  mint: string;
  createdSlot: number;
  creator: string;
  completedSlot: number | null;
  pts: Pt[];
}

const mintList: MintInfo[] = [];
for (const [mint, evs] of eventsByMint) {
  let createdSlot = evs[0].slot;
  let creator = '';
  let completedSlot: number | null = null;
  const pts: Pt[] = [];
  for (const ev of evs) {
    if (ev.event === 'CreateEvent') { createdSlot = ev.slot; creator = ev.creator ?? ''; }
    else if (ev.event === 'TradeEvent') {
      const rq = Number(ev.real_quote_reserves) / 1e9;
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      pts.push({
        slot: ev.slot, rq, vq, vt, price: vt > 0 ? vq / vt : 0,
        isBuy: !!ev.is_buy, qSol: Number(ev.quote_amount) / 1e9,
        tok: Number(ev.token_amount), user: ev.user ?? ''
      });
    } else if (ev.event === 'CompleteEvent') completedSlot = ev.slot;
  }
  if (pts.length > 0) mintList.push({ mint, createdSlot, creator, completedSlot, pts });
}

function priceAt(pts: Pt[], targetSlot: number): Pt | null {
  let lo = 0, hi = pts.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (pts[m].slot <= targetSlot) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans >= 0 ? pts[ans] : null;
}

// A. Inspect the 35 completed coins! How long did they take, how many trades/users?
console.log('=== A. COMPLETED COINS ANATOMY ===');
let fastGrad = 0, slowGrad = 0;
for (const m of mintList) {
  if (m.completedSlot === null) continue;
  const dur = m.completedSlot - m.createdSlot;
  const users = new Set(m.pts.map(p => p.user)).size;
  const maxRq = Math.max(...m.pts.map(p => p.rq));
  if (dur <= 5) fastGrad++; else slowGrad++;
  if (dur > 5) {
    // find when it first crossed 10, 20, 40 SOL
    const s10 = m.pts.find(p => p.rq >= 10)?.slot ?? -1;
    const s20 = m.pts.find(p => p.rq >= 20)?.slot ?? -1;
    const s40 = m.pts.find(p => p.rq >= 40)?.slot ?? -1;
    console.log(`  ${m.mint.slice(0,8)} Q${quarterOf(m.createdSlot)} dur=${String(dur).padStart(5)} trades=${String(m.pts.length).padStart(4)} users=${String(users).padStart(3)} maxRq=${maxRq.toFixed(1)} s10=+${s10-m.createdSlot} s20=+${s20-m.createdSlot} s40=+${s40-m.createdSlot}`);
  }
}
console.log(`Total completed: fast(<=5 slots)=${fastGrad}, organic(>5 slots)=${slowGrad}`);

// B. Anatomy of BIG MOVERS: coins that went from some point (rq >= 2) to +40% or more at some later point >= 5 slots later
console.log('\n=== B. ALL COINS WITH MAX RQ >= 15 SOL: WHAT SEPARATES WINNERS FROM RUGS? ===');
let bigCoins = mintList.filter(m => Math.max(...m.pts.map(p => p.rq)) >= 15);
console.log(`Coins reaching rq >= 15 SOL: ${bigCoins.length}`);

// Check entry right when coin crosses rq >= 15 (at s+2), segmented by features!
interface EntrySample {
  q: number;
  ageSlots: number;
  totalTrades: number;
  uniqueBuyers: number;
  uniqueSellers: number;
  buyCount: number;
  sellCount: number;
  topHolderShare: number; // share of net bought tokens held by top 1 holder
  top3Share: number;
  creatorShare: number;
  creatorSoldOut: boolean;
  sameSlotCluster: number; // fraction of volume in first 2 slots
  washRatio: number; // fraction of volume by users who both bought and sold
  recentUniqueBuyers20: number;
  recentNetFlow20: number;
  ret30: number;
  ret100: number;
  ret300: number;
  maxRet300: number;
  graduated: boolean;
}

function collectAtCrossing(th: number): EntrySample[] {
  const out: EntrySample[] = [];
  for (const m of mintList) {
    const balances = new Map<string, number>();
    const boughtBy = new Map<string, number>();
    const soldBy = new Map<string, number>();
    let totalNetTok = 0;
    let totalVol = 0;
    let first2Vol = 0;
    let buyCount = 0, sellCount = 0;
    let hitIdx = -1;

    for (let i = 0; i < m.pts.length; i++) {
      const p = m.pts[i];
      totalVol += p.qSol;
      if (p.slot <= m.createdSlot + 2) first2Vol += p.qSol;
      if (p.isBuy) {
        buyCount++;
        balances.set(p.user, (balances.get(p.user) ?? 0) + p.tok);
        boughtBy.set(p.user, (boughtBy.get(p.user) ?? 0) + p.qSol);
        totalNetTok += p.tok;
      } else {
        sellCount++;
        balances.set(p.user, Math.max(0, (balances.get(p.user) ?? 0) - p.tok));
        soldBy.set(p.user, (soldBy.get(p.user) ?? 0) + p.qSol);
        totalNetTok = Math.max(0, totalNetTok - p.tok);
      }
      if (p.rq >= th) {
        hitIdx = i;
        break;
      }
    }
    if (hitIdx < 0) continue;
    const hitSlot = m.pts[hitIdx].slot;
    if (m.completedSlot !== null && m.completedSlot <= hitSlot + 2) continue;
    const entry = priceAt(m.pts, hitSlot + 2);
    if (!entry || entry.price <= 0) continue;

    // holder concentration
    const bals = [...balances.values()].filter(v => v > 0).sort((a, b) => b - a);
    const sumBal = bals.reduce((a, b) => a + b, 0) || 1;
    const top1 = (bals[0] ?? 0) / sumBal;
    const top3 = ((bals[0] ?? 0) + (bals[1] ?? 0) + (bals[2] ?? 0)) / sumBal;
    const creatorBal = balances.get(m.creator) ?? 0;
    const creatorBought = boughtBy.get(m.creator) ?? 0;
    const creatorSoldOut = creatorBought > 0 && creatorBal <= 0;

    let washVol = 0;
    for (const [u, b] of boughtBy) {
      const s = soldBy.get(u) ?? 0;
      if (s > 0) washVol += Math.min(b, s) * 2;
    }

    const recBuyers = new Set<string>();
    let recFlow = 0;
    for (let j = hitIdx; j >= 0 && hitSlot - m.pts[j].slot <= 20; j--) {
      if (m.pts[j].isBuy) { recBuyers.add(m.pts[j].user); recFlow += m.pts[j].qSol; }
      else recFlow -= m.pts[j].qSol;
    }

    const retAt = (h: number) => {
      const t = m.completedSlot !== null ? Math.min(hitSlot + 2 + h, m.completedSlot) : hitSlot + 2 + h;
      const ex = priceAt(m.pts, t);
      return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
    };
    let maxP = entry.price;
    for (let j = hitIdx; j < m.pts.length; j++) {
      if (m.pts[j].slot <= hitSlot + 2) continue;
      if (m.pts[j].slot > hitSlot + 302) break;
      if (m.pts[j].price > maxP) maxP = m.pts[j].price;
    }

    out.push({
      q: quarterOf(hitSlot),
      ageSlots: hitSlot - m.createdSlot,
      totalTrades: hitIdx + 1,
      uniqueBuyers: boughtBy.size,
      uniqueSellers: soldBy.size,
      buyCount, sellCount,
      topHolderShare: top1,
      top3Share: top3,
      creatorShare: creatorBal / sumBal,
      creatorSoldOut,
      sameSlotCluster: first2Vol / Math.max(1e-9, totalVol),
      washRatio: washVol / Math.max(1e-9, totalVol),
      recentUniqueBuyers20: recBuyers.size,
      recentNetFlow20: recFlow,
      ret30: retAt(30),
      ret100: retAt(100),
      ret300: retAt(300),
      maxRet300: maxP / entry.price - 1 - 0.0252,
      graduated: m.completedSlot !== null,
    });
  }
  return out;
}

function summarize(name: string, arr: EntrySample[]) {
  if (arr.length === 0) return;
  const avg = (fn: (x: EntrySample) => number) => (arr.reduce((s, x) => s + fn(x), 0) / arr.length * 100).toFixed(2) + '%';
  const grad = (arr.filter(x => x.graduated).length / arr.length * 100).toFixed(1) + '%';
  const qs = [0, 1, 2, 3].map(q => {
    const sub = arr.filter(x => x.q === q);
    if (!sub.length) return `Q${q}:-(0)`;
    const a = sub.reduce((s, x) => s + x.ret100, 0) / sub.length * 100;
    return `Q${q}:${a.toFixed(1)}%(${sub.length})`;
  }).join(' ');
  console.log(`${name.padEnd(36)} | n=${String(arr.length).padStart(3)} grad=${grad.padStart(5)} | r30:${avg(x=>x.ret30).padStart(7)} r100:${avg(x=>x.ret100).padStart(7)} r300:${avg(x=>x.ret300).padStart(7)} max300:${avg(x=>x.maxRet300).padStart(7)} | ${qs}`);
}

for (const th of [10, 20, 35]) {
  console.log(`\n--- Crossing RQ >= ${th} SOL ---`);
  const s = collectAtCrossing(th);
  summarize('ALL', s);
  summarize('age <= 10 slots', s.filter(x => x.ageSlots <= 10));
  summarize('age 11..100 slots', s.filter(x => x.ageSlots > 10 && x.ageSlots <= 100));
  summarize('age 101..500 slots', s.filter(x => x.ageSlots > 100 && x.ageSlots <= 500));
  summarize('age > 500 slots', s.filter(x => x.ageSlots > 500));
  summarize('topHolder < 0.15', s.filter(x => x.topHolderShare < 0.15));
  summarize('topHolder >= 0.30', s.filter(x => x.topHolderShare >= 0.30));
  summarize('top3 < 0.35', s.filter(x => x.top3Share < 0.35));
  summarize('top3 >= 0.60', s.filter(x => x.top3Share >= 0.60));
  summarize('uniqueBuyers >= 30', s.filter(x => x.uniqueBuyers >= 30));
  summarize('uniqueBuyers >= 60', s.filter(x => x.uniqueBuyers >= 60));
  summarize('uniqueBuyers < 15', s.filter(x => x.uniqueBuyers < 15));
  summarize('first2Vol < 0.20 (no bundle)', s.filter(x => x.sameSlotCluster < 0.20));
  summarize('first2Vol >= 0.50 (bundled)', s.filter(x => x.sameSlotCluster >= 0.50));
  summarize('creatorSoldOut == true', s.filter(x => x.creatorSoldOut));
  summarize('creatorShare < 0.05', s.filter(x => x.creatorShare < 0.05));
  summarize('creatorShare >= 0.15', s.filter(x => x.creatorShare >= 0.15));
  summarize('washRatio < 0.20', s.filter(x => x.washRatio < 0.20));
  summarize('washRatio >= 0.50', s.filter(x => x.washRatio >= 0.50));
  summarize('recBuyers20 >= 15', s.filter(x => x.recentUniqueBuyers20 >= 15));
  summarize('recBuyers20 >= 25', s.filter(x => x.recentUniqueBuyers20 >= 25));
  summarize('ORGANIC (top3<0.4 & uBuy>=30 & f2<0.3)', s.filter(x => x.top3Share < 0.40 && x.uniqueBuyers >= 30 && x.sameSlotCluster < 0.30));
  summarize('ORGANIC + recBuyers20>=12', s.filter(x => x.top3Share < 0.40 && x.uniqueBuyers >= 30 && x.sameSlotCluster < 0.30 && x.recentUniqueBuyers20 >= 12));
}
