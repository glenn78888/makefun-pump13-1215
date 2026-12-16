import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

interface Ev {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  slot: number;
  mint: string;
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
  let createdSlot = evs[0].slot, creator = '', completedSlot: number | null = null;
  const pts: Pt[] = [];
  for (const ev of evs) {
    if (ev.event === 'CreateEvent') { createdSlot = ev.slot; creator = ev.creator ?? ''; }
    else if (ev.event === 'TradeEvent') {
      const rq = Number(ev.real_quote_reserves) / 1e9;
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      pts.push({
        slot: ev.slot, rq, price: vt > 0 ? vq / vt : 0,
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

// 1. Pullback depth conditioning on organic coins!
console.log('=== 1. ORGANIC COINS BY DRAWDOWN FROM PEAK AT ENTRY ===');
interface TradeCand {
  m: MintInfo;
  idx: number;
  slot: number;
  q: number;
  rq: number;
  ddFromPeak: number;
  entryPrice: number;
  holders: number;
  top3: number;
  recBuyers: number;
  ret30: number;
  ret100: number;
  ret200: number;
  ret300: number;
  ret600: number;
  ret1200: number;
}

function scanOrganic(minRq: number, minHolders: number, maxTop3: number, minRecBuyers: number, minDd: number, maxDd: number, requireSellTrigger: boolean, requireBuyTrigger: boolean) {
  const cands: TradeCand[] = [];
  for (const m of mintList) {
    const bal = new Map<string, number>();
    let peakPrice = 0;
    let left30 = 0;
    const recBuyers = new Map<string, number>();
    let recNetSol = 0;
    let triggered = false;

    for (let i = 0; i < m.pts.length; i++) {
      const p = m.pts[i];
      if (p.price > peakPrice) peakPrice = p.price;
      if (p.isBuy) {
        bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
        recBuyers.set(p.user, (recBuyers.get(p.user) ?? 0) + 1);
        recNetSol += p.qSol;
      } else {
        const nb = (bal.get(p.user) ?? 0) - p.tok;
        if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
        recNetSol -= p.qSol;
      }
      while (left30 <= i && p.slot - m.pts[left30].slot > 30) {
        const lp = m.pts[left30];
        if (lp.isBuy) {
          const c = (recBuyers.get(lp.user) ?? 1) - 1;
          if (c <= 0) recBuyers.delete(lp.user); else recBuyers.set(lp.user, c);
          recNetSol -= lp.qSol;
        } else recNetSol += lp.qSol;
        left30++;
      }

      if (triggered) break;
      if (p.rq < minRq || p.rq > 80) continue;
      if (p.slot - m.createdSlot < 5) continue;
      if (bal.size < minHolders) continue;
      if (recBuyers.size < minRecBuyers) continue;
      if (requireSellTrigger && p.isBuy) continue;
      if (requireBuyTrigger && !p.isBuy) continue;

      const dd = 1 - p.price / peakPrice;
      if (dd < minDd || dd > maxDd) continue;

      let sum = 0, t1 = 0, t2 = 0, t3 = 0;
      for (const v of bal.values()) {
        sum += v;
        if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
        else if (v > t2) { t3 = t2; t2 = v; }
        else if (v > t3) { t3 = v; }
      }
      if (sum <= 0) continue;
      const top3 = (t1 + t2 + t3) / sum;
      if (top3 > maxTop3) continue;
      const cShare = (bal.get(m.creator) ?? 0) / sum;
      if (cShare > 0.10) continue;

      if (m.completedSlot !== null && m.completedSlot <= p.slot + 2) break;
      const entry = priceAt(m.pts, p.slot + 2);
      if (!entry || entry.price <= 0) break;
      triggered = true;

      const retAt = (h: number) => {
        const t = m.completedSlot !== null ? Math.min(p.slot + 2 + h, m.completedSlot) : p.slot + 2 + h;
        const ex = priceAt(m.pts, t);
        return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
      };
      cands.push({
        m, idx: i, slot: p.slot, q: quarterOf(p.slot), rq: p.rq, ddFromPeak: dd,
        entryPrice: entry.price, holders: bal.size, top3, recBuyers: recBuyers.size,
        ret30: retAt(30), ret100: retAt(100), ret200: retAt(200), ret300: retAt(300), ret600: retAt(600), ret1200: retAt(1200)
      });
    }
  }
  return cands;
}

function show(label: string, cs: TradeCand[]) {
  if (!cs.length) { console.log(`${label.padEnd(42)} | n=0`); return; }
  const avg = (fn: (x: TradeCand) => number) => (cs.reduce((s, x) => s + fn(x), 0) / cs.length * 100).toFixed(2) + '%';
  const med = (fn: (x: TradeCand) => number) => {
    const a = cs.map(fn).sort((x, y) => x - y);
    return (a[Math.floor(a.length / 2)] * 100).toFixed(1) + '%';
  };
  const qStr = [0, 1, 2, 3].map(q => {
    const sub = cs.filter(x => x.q === q);
    if (!sub.length) return `Q${q}:-(0)`;
    const a = sub.reduce((s, x) => s + x.ret200, 0) / sub.length * 100;
    return `Q${q}:${a.toFixed(1)}%(${sub.length})`;
  }).join(' ');
  console.log(`${label.padEnd(42)} | n=${String(cs.length).padStart(3)} | r30:${avg(x=>x.ret30).padStart(7)} r100:${avg(x=>x.ret100).padStart(7)} r200:${avg(x=>x.ret200).padStart(7)} r300:${avg(x=>x.ret300).padStart(7)} r600:${avg(x=>x.ret600).padStart(7)} med200:${med(x=>x.ret200).padStart(6)} | 200sQ: ${qStr}`);
}

show('rq>=5 h>=30 t3<=.35 rb>=6 dd 0..5%', scanOrganic(5, 30, 0.35, 6, 0, 0.05, false, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 5..20%', scanOrganic(5, 30, 0.35, 6, 0.05, 0.20, false, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 10..30%', scanOrganic(5, 30, 0.35, 6, 0.10, 0.30, false, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 15..40%', scanOrganic(5, 30, 0.35, 6, 0.15, 0.40, false, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 25..60%', scanOrganic(5, 30, 0.35, 6, 0.25, 0.60, false, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 10..30% SELL', scanOrganic(5, 30, 0.35, 6, 0.10, 0.30, true, false));
show('rq>=5 h>=30 t3<=.35 rb>=6 dd 10..30% BUY', scanOrganic(5, 30, 0.35, 6, 0.10, 0.30, false, true));

console.log('\n--- Mid/High RQ (rq>=10 and rq>=15) ---');
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 0..5%', scanOrganic(10, 35, 0.35, 6, 0, 0.05, false, false));
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 5..25%', scanOrganic(10, 35, 0.35, 6, 0.05, 0.25, false, false));
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 10..35%', scanOrganic(10, 35, 0.35, 6, 0.10, 0.35, false, false));
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 15..45%', scanOrganic(10, 35, 0.35, 6, 0.15, 0.45, false, false));
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 15..45% SELL', scanOrganic(10, 35, 0.35, 6, 0.15, 0.45, true, false));
show('rq>=10 h>=35 t3<=.35 rb>=6 dd 15..45% BUY', scanOrganic(10, 35, 0.35, 6, 0.15, 0.45, false, true));
show('rq>=15 h>=40 t3<=.35 rb>=8 dd 5..30%', scanOrganic(15, 40, 0.35, 8, 0.05, 0.30, false, false));
show('rq>=15 h>=40 t3<=.35 rb>=8 dd 15..45%', scanOrganic(15, 40, 0.35, 8, 0.15, 0.45, false, false));
show('rq>=15 h>=40 t3<=.35 rb>=8 dd 20..50%', scanOrganic(15, 40, 0.35, 8, 0.20, 0.50, false, false));
show('rq>=20 h>=45 t3<=.35 rb>=8 dd 10..40%', scanOrganic(20, 45, 0.35, 8, 0.10, 0.40, false, false));
show('rq>=25 h>=50 t3<=.35 rb>=8 dd 10..40%', scanOrganic(25, 50, 0.35, 8, 0.10, 0.40, false, false));

// 2. Test EXIT policies on the best candidate set!
console.log('\n=== 2. EXIT STRATEGY COMPARISON ON ORGANIC PULLBACKS (rq>=5 h>=30 t3<=.35 rb>=6 dd 10..35%) ===');
const baseSet = scanOrganic(5, 30, 0.35, 6, 0.10, 0.35, false, false);
console.log(`Base set size: ${baseSet.length} (Q0..Q3: ${[0,1,2,3].map(q=>baseSet.filter(x=>x.q===q).length).join('/')})`);

function evalExit(label: string, tp: number, sl: number, trailAct: number, trailDd: number, maxHold: number, idleSlots: number) {
  const rets: number[] = [];
  const qRets = [[], [], [], []] as number[][];
  let wins = 0;
  for (const c of baseSet) {
    const entrySlot = c.slot + 2;
    const endCap = c.m.completedSlot !== null ? Math.min(entrySlot + maxHold, c.m.completedSlot) : entrySlot + maxHold;
    let bestP = c.entryPrice;
    let exitSlot = endCap;
    let lastTradeSlot = entrySlot;

    for (let j = c.idx + 1; j < c.m.pts.length; j++) {
      const pt = c.m.pts[j];
      if (pt.slot <= entrySlot) continue;
      if (pt.slot - lastTradeSlot >= idleSlots && lastTradeSlot + idleSlots < exitSlot) {
        exitSlot = Math.min(lastTradeSlot + idleSlots + 2, endCap);
        break;
      }
      if (pt.slot >= exitSlot) break;
      lastTradeSlot = pt.slot;
      if (pt.price > bestP) bestP = pt.price;
      const ret = pt.price / c.entryPrice - 1;
      const ddBest = 1 - pt.price / bestP;
      if (ret >= tp || ret <= sl || (bestP >= c.entryPrice * (1 + trailAct) && ddBest >= trailDd)) {
        exitSlot = Math.min(pt.slot + 2, endCap);
        break;
      }
    }
    if (exitSlot === endCap && endCap - lastTradeSlot > idleSlots) {
      exitSlot = Math.min(lastTradeSlot + idleSlots + 2, endCap);
    }
    const ex = priceAt(c.m.pts, exitSlot);
    const r = ex ? ex.price / c.entryPrice - 1 - 0.0252 : 0;
    rets.push(r);
    qRets[c.q].push(r);
    if (r > 0) wins++;
  }
  const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
  const sum = (a: number[]) => (a.reduce((x, y) => x + y, 0) * 100).toFixed(1) + '%';
  const qStr = qRets.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
  console.log(`${label.padEnd(40)} | avg:${avg(rets).padStart(7)} sum:${sum(rets).padStart(7)} win:${(wins/rets.length*100).toFixed(1)}% | ${qStr}`);
}

evalExit('Hold 200s only', 99, -99, 99, 99, 200, 99999);
evalExit('Hold 400s only', 99, -99, 99, 99, 400, 99999);
evalExit('Hold 800s only', 99, -99, 99, 99, 800, 99999);
evalExit('TP +25%, hold 500s', 0.25, -99, 99, 99, 500, 99999);
evalExit('TP +40%, hold 500s', 0.40, -99, 99, 99, 500, 99999);
evalExit('TP +60%, hold 600s', 0.60, -99, 99, 99, 600, 99999);
evalExit('TP +100%, hold 800s', 1.00, -99, 99, 99, 800, 99999);
evalExit('TP +50% SL -35% hold 600s', 0.50, -0.35, 99, 99, 600, 99999);
evalExit('TP +80% SL -35% hold 800s', 0.80, -0.35, 99, 99, 800, 99999);
evalExit('Trail act+30% dd20% SL-35% hold800', 99, -0.35, 0.30, 0.20, 800, 99999);
evalExit('Trail act+25% dd18% noSL hold800', 99, -99, 0.25, 0.18, 800, 99999);
evalExit('Trail act+40% dd25% noSL hold1000', 99, -99, 0.40, 0.25, 1000, 99999);
evalExit('Idle 80s + Trail act+35% dd22% hold800', 99, -99, 0.35, 0.22, 800, 80);
evalExit('Idle 120s + TP +60% hold800', 0.60, -99, 99, 99, 800, 120);
evalExit('Idle 150s + hold800 (no SL/TP)', 99, -99, 99, 99, 800, 150);
