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

// Evaluate entering a coin the FIRST time it satisfies a decentralized-organic condition at any slot!
// Test various (minRq, minHolders, maxTop3, minBuyersPerSol, minRecBuyers, minNetFlow)
interface Rule {
  name: string;
  minRq: number;
  maxRq: number;
  minActiveHolders: number;
  minHoldersPerSol: number;
  maxTop1: number;
  maxTop3: number;
  maxHHI: number;
  maxCreatorShare: number;
  minRecBuyers30: number;
  minRecNetSol30: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  requireNewHigh?: boolean;
  maxDrawdownFromPeak?: number;
}

function testRule(rule: Rule) {
  const rets30: number[] = [], rets100: number[] = [], rets300: number[] = [], retsTrail: number[] = [];
  const qCnt = [0, 0, 0, 0];
  const qRet = [0, 0, 0, 0];
  const qTrail = [0, 0, 0, 0];
  let grads = 0;

  for (const m of mintList) {
    const bal = new Map<string, number>();
    let peakPrice = 0;
    let triggered = false;
    let left30 = 0;
    const recBuyers = new Map<string, number>();
    let recNetSol = 0;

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
        } else {
          recNetSol += lp.qSol;
        }
        left30++;
      }

      if (triggered) break;
      const age = p.slot - m.createdSlot;
      if (p.rq < rule.minRq || p.rq > rule.maxRq) continue;
      if (age < rule.minAgeSlots || age > rule.maxAgeSlots) continue;
      if (recBuyers.size < rule.minRecBuyers30 || recNetSol < rule.minRecNetSol30) continue;
      if (rule.requireNewHigh && p.price < peakPrice * 0.995) continue;
      if (rule.maxDrawdownFromPeak !== undefined && p.price < peakPrice * (1 - rule.maxDrawdownFromPeak)) continue;

      const activeHolders = bal.size;
      if (activeHolders < rule.minActiveHolders) continue;
      if (activeHolders / Math.max(0.1, p.rq) < rule.minHoldersPerSol) continue;

      // Compute concentration
      let sum = 0, top1 = 0, top2 = 0, top3 = 0, sumSq = 0;
      for (const v of bal.values()) {
        sum += v;
        if (v > top1) { top3 = top2; top2 = top1; top1 = v; }
        else if (v > top2) { top3 = top2; top2 = v; }
        else if (v > top3) { top3 = v; }
      }
      if (sum <= 0) continue;
      const t1 = top1 / sum;
      const t3 = (top1 + top2 + top3) / sum;
      if (t1 > rule.maxTop1 || t3 > rule.maxTop3) continue;
      const cShare = (bal.get(m.creator) ?? 0) / sum;
      if (cShare > rule.maxCreatorShare) continue;
      for (const v of bal.values()) { const s = v / sum; sumSq += s * s; }
      if (sumSq > rule.maxHHI) continue;

      // Trigger!
      if (m.completedSlot !== null && m.completedSlot <= p.slot + 2) break;
      const entry = priceAt(m.pts, p.slot + 2);
      if (!entry || entry.price <= 0) break;
      triggered = true;
      if (m.completedSlot !== null) grads++;

      const retAt = (h: number) => {
        const t = m.completedSlot !== null ? Math.min(p.slot + 2 + h, m.completedSlot) : p.slot + 2 + h;
        const ex = priceAt(m.pts, t);
        return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
      };
      const r30 = retAt(30), r100 = retAt(100), r300 = retAt(300);

      // Simulate simple trailing stop / hard stop / time stop (with 2-slot exit latency!)
      let bestP = entry.price;
      let exitSlot = m.completedSlot !== null ? Math.min(p.slot + 2 + 500, m.completedSlot) : p.slot + 2 + 500;
      for (let j = i + 1; j < m.pts.length; j++) {
        const pt = m.pts[j];
        if (pt.slot <= p.slot + 2) continue;
        if (pt.slot >= exitSlot) break;
        if (pt.price > bestP) bestP = pt.price;
        const ddFromEntry = pt.price / entry.price - 1;
        const ddFromBest = 1 - pt.price / bestP;
        if (ddFromEntry <= -0.15 || (bestP > entry.price * 1.12 && ddFromBest >= 0.12)) {
          exitSlot = m.completedSlot !== null ? Math.min(pt.slot + 2, m.completedSlot) : pt.slot + 2;
          break;
        }
      }
      const exTrail = priceAt(m.pts, exitSlot);
      const rTrail = exTrail ? exTrail.price / entry.price - 1 - 0.0252 : 0;

      rets30.push(r30); rets100.push(r100); rets300.push(r300); retsTrail.push(rTrail);
      const q = quarterOf(p.slot);
      qCnt[q]++;
      qRet[q] += r100;
      qTrail[q] += rTrail;
    }
  }

  const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : 'N/A';
  const qStr = qCnt.map((c, q) => `Q${q}:${c ? (qTrail[q] / c * 100).toFixed(1) + '%' : '-'}(${c})`).join(' ');
  console.log(`${rule.name.padEnd(38)} | n=${String(rets100.length).padStart(3)} g=${String(grads).padStart(2)} | r30:${avg(rets30).padStart(7)} r100:${avg(rets100).padStart(7)} r300:${avg(rets300).padStart(7)} trl:${avg(retsTrail).padStart(7)} | trlQ: ${qStr}`);
}

const rules: Rule[] = [
  { name: 'R1: rq>=3 hold>=20 h/s>=3 t3<=0.45', minRq: 3, maxRq: 80, minActiveHolders: 20, minHoldersPerSol: 3, maxTop1: 0.20, maxTop3: 0.45, maxHHI: 0.12, maxCreatorShare: 0.15, minRecBuyers30: 5, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R2: rq>=4 hold>=25 h/s>=3 t3<=0.40', minRq: 4, maxRq: 80, minActiveHolders: 25, minHoldersPerSol: 3, maxTop1: 0.18, maxTop3: 0.40, maxHHI: 0.10, maxCreatorShare: 0.12, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R3: rq>=5 hold>=25 h/s>=2.5 t3<=0.40', minRq: 5, maxRq: 80, minActiveHolders: 25, minHoldersPerSol: 2.5, maxTop1: 0.18, maxTop3: 0.40, maxHHI: 0.10, maxCreatorShare: 0.10, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R4: rq>=5 hold>=30 h/s>=2.0 t3<=0.35', minRq: 5, maxRq: 80, minActiveHolders: 30, minHoldersPerSol: 2.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R5: rq>=8 hold>=35 h/s>=2.0 t3<=0.35', minRq: 8, maxRq: 80, minActiveHolders: 35, minHoldersPerSol: 2.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 8, minRecNetSol30: 1.0, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R6: rq>=10 hold>=40 h/s>=1.5 t3<=0.35', minRq: 10, maxRq: 80, minActiveHolders: 40, minHoldersPerSol: 1.5, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 8, minRecNetSol30: 1.0, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R7: rq>=15 hold>=45 t3<=0.35 rb>=10', minRq: 15, maxRq: 80, minActiveHolders: 45, minHoldersPerSol: 1.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 10, minRecNetSol30: 1.5, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R8: rq>=25 hold>=50 t3<=0.35 rb>=12', minRq: 25, maxRq: 80, minActiveHolders: 50, minHoldersPerSol: 0.8, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 12, minRecNetSol30: 2.0, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R9: rq>=35 hold>=50 t3<=0.35 rb>=10', minRq: 35, maxRq: 80, minActiveHolders: 50, minHoldersPerSol: 0.5, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 10, minRecNetSol30: 2.0, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R10: R3 + newHigh', minRq: 5, maxRq: 80, minActiveHolders: 25, minHoldersPerSol: 2.5, maxTop1: 0.18, maxTop3: 0.40, maxHHI: 0.10, maxCreatorShare: 0.10, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
  { name: 'R11: R4 + newHigh', minRq: 5, maxRq: 80, minActiveHolders: 30, minHoldersPerSol: 2.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
  { name: 'R12: R5 + newHigh', minRq: 8, maxRq: 80, minActiveHolders: 35, minHoldersPerSol: 2.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 8, minRecNetSol30: 1.0, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
  { name: 'R13: rq>=2 hold>=15 h/s>=4 t3<=0.40', minRq: 2, maxRq: 80, minActiveHolders: 15, minHoldersPerSol: 4.0, maxTop1: 0.18, maxTop3: 0.40, maxHHI: 0.10, maxCreatorShare: 0.12, minRecBuyers30: 5, minRecNetSol30: 0.3, minAgeSlots: 5, maxAgeSlots: 10000 },
  { name: 'R14: rq>=2 hold>=15 h/s>=4 t3<=0.40 NH', minRq: 2, maxRq: 80, minActiveHolders: 15, minHoldersPerSol: 4.0, maxTop1: 0.18, maxTop3: 0.40, maxHHI: 0.10, maxCreatorShare: 0.12, minRecBuyers30: 5, minRecNetSol30: 0.3, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
  { name: 'R15: rq>=2 hold>=20 h/s>=3.5 t3<=0.35 NH', minRq: 2, maxRq: 80, minActiveHolders: 20, minHoldersPerSol: 3.5, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.10, minRecBuyers30: 5, minRecNetSol30: 0.4, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
  { name: 'R16: rq>=3 hold>=20 h/s>=3.0 t3<=0.35 c<0.05', minRq: 3, maxRq: 80, minActiveHolders: 20, minHoldersPerSol: 3.0, maxTop1: 0.15, maxTop3: 0.35, maxHHI: 0.08, maxCreatorShare: 0.05, minRecBuyers30: 6, minRecNetSol30: 0.5, minAgeSlots: 5, maxAgeSlots: 10000, requireNewHigh: true },
];

for (const r of rules) testRule(r);
