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

interface MintRec {
  mint: string;
  createdSlot: number;
  creator: string;
  completedSlot: number | null;
  pts: any[];
}
const mints: MintRec[] = [];
for (const [mint, evs] of eventsByMint) {
  let createdSlot = evs[0].slot, creator = '', completedSlot: number | null = null;
  const pts: any[] = [];
  for (const ev of evs) {
    if (ev.event === 'CreateEvent') { createdSlot = ev.slot; creator = ev.creator; }
    else if (ev.event === 'TradeEvent') {
      const rq = Number(ev.real_quote_reserves) / 1e9;
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      pts.push({ slot: ev.slot, rq, price: vq / vt, isBuy: ev.is_buy, qSol: Number(ev.quote_amount) / 1e9, tok: Number(ev.token_amount), user: ev.user });
    } else if (ev.event === 'CompleteEvent') completedSlot = ev.slot;
  }
  if (pts.length > 0) mints.push({ mint, createdSlot, creator, completedSlot, pts });
}

// =========================================================================
// TEST MECHANISM 2: WHALE / CREATOR FULL EXIT ("EXHAUSTED DUMPER") BOUNCE
// =========================================================================
console.log('=== MECHANISM 2: WHALE / CREATOR FULL EXIT BOUNCE ===');
for (const minDumpSol of [1.5, 3.0, 5.0]) {
  for (const minRqAfter of [5, 15, 25]) {
    for (const reqFullExit of [false, true]) {
      const r15: number[] = [], r50: number[] = [], r150: number[] = [], r300: number[] = [];
      const qR = [[], [], [], []] as number[][];
      for (const m of mints) {
        const bal = new Map<string, number>();
        let triggered = false;
        for (let i = 0; i < m.pts.length; i++) {
          const p = m.pts[i];
          const prevBal = bal.get(p.user) ?? 0;
          if (p.isBuy) bal.set(p.user, prevBal + p.tok);
          else {
            const nb = prevBal - p.tok;
            if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
          }
          if (triggered) break;
          if (p.isBuy) continue;
          if (p.qSol < minDumpSol || p.rq < minRqAfter) continue;
          const fullyExited = !bal.has(p.user) || (bal.get(p.user)! < prevBal * 0.05);
          if (reqFullExit && !fullyExited) continue;
          if (bal.size < 25) continue;

          // Check remaining holder concentration is healthy!
          let sum = 0, t1 = 0, t2 = 0, t3 = 0;
          for (const v of bal.values()) {
            sum += v;
            if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
            else if (v > t2) { t3 = t2; t2 = v; }
            else if (v > t3) { t3 = v; }
          }
          if (sum <= 0 || (t1 + t2 + t3) / sum > 0.35) continue;
          if (m.completedSlot !== null && m.completedSlot <= p.slot + 2) break;
          const entry = priceAt(m.pts, p.slot + 2);
          if (!entry) break;
          triggered = true;

          const retAt = (h: number) => {
            const t = m.completedSlot !== null ? Math.min(p.slot + 2 + h, m.completedSlot) : p.slot + 2 + h;
            const ex = priceAt(m.pts, t);
            return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
          };
          r15.push(retAt(15)); r50.push(retAt(50)); r150.push(retAt(150)); r300.push(retAt(300));
          qR[quarterOf(p.slot)].push(retAt(150));
        }
      }
      if (r150.length < 10) continue;
      const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
      const qStr = qR.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
      console.log(`dump>=${minDumpSol} rq>=${String(minRqAfter).padStart(2)} full=${reqFullExit ? 'Y' : 'N'} | n=${String(r150.length).padStart(3)} | r15:${avg(r15).padStart(7)} r50:${avg(r50).padStart(7)} r150:${avg(r150).padStart(7)} r300:${avg(r300).padStart(7)} | 150sQ: ${qStr}`);
    }
  }
}

// =========================================================================
// TEST MECHANISM 1B: FLOW-DECAY EXIT ON ORGANIC RUNNERS (NO UPSIDE CAP!)
// =========================================================================
console.log('\n=== MECHANISM 1B: ORGANIC CROSSINGS + FLOW-DECAY EXIT (NO TP CAP!) ===');
function testOrganicWithFlowExit(label: string, minRq: number, minHold: number, maxTop3: number, maxF2: number, minUBuy20: number, minNetSol20: number) {
  const trades: { q: number; retHold200: number; retFlowExit: number; retSmartExit: number; rq: number; grad: boolean }[] = [];

  for (const m of mints) {
    const bal = new Map<string, number>();
    let totalVol = 0, first2Vol = 0;
    let left20 = 0;
    const recUB = new Map<string, number>();
    let recNetSol = 0;
    let entryIdx = -1;

    for (let i = 0; i < m.pts.length; i++) {
      const p = m.pts[i];
      totalVol += p.qSol;
      if (p.slot <= m.createdSlot + 2) first2Vol += p.qSol;
      if (p.isBuy) {
        bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
        recUB.set(p.user, (recUB.get(p.user) ?? 0) + 1);
        recNetSol += p.qSol;
      } else {
        const nb = (bal.get(p.user) ?? 0) - p.tok;
        if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
        recNetSol -= p.qSol;
      }
      while (left20 <= i && p.slot - m.pts[left20].slot > 20) {
        const lp = m.pts[left20];
        if (lp.isBuy) {
          const c = (recUB.get(lp.user) ?? 1) - 1;
          if (c <= 0) recUB.delete(lp.user); else recUB.set(lp.user, c);
          recNetSol -= lp.qSol;
        } else recNetSol += lp.qSol;
        left20++;
      }

      if (p.rq < minRq || p.rq > 78) continue;
      if (p.slot - m.createdSlot < 6) continue;
      if (bal.size < minHold) continue;
      if (recUB.size < minUBuy20 || recNetSol < minNetSol20) continue;
      if (first2Vol / Math.max(1e-9, totalVol) > maxF2) continue;

      let sum = 0, t1 = 0, t2 = 0, t3 = 0;
      for (const v of bal.values()) {
        sum += v;
        if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
        else if (v > t2) { t3 = t2; t2 = v; }
        else if (v > t3) { t3 = v; }
      }
      if (sum <= 0 || (t1 + t2 + t3) / sum > maxTop3) continue;
      if ((bal.get(m.creator) ?? 0) / sum > 0.08) continue;

      entryIdx = i;
      break;
    }

    if (entryIdx < 0) continue;
    const decSlot = m.pts[entryIdx].slot;
    if (m.completedSlot !== null && m.completedSlot <= decSlot + 2) continue;
    const entry = priceAt(m.pts, decSlot + 2);
    if (!entry || entry.price <= 0) continue;

    // 1. Fixed 200-slot hold
    const t200 = m.completedSlot !== null ? Math.min(decSlot + 202, m.completedSlot) : decSlot + 202;
    const ex200 = priceAt(m.pts, t200);
    const retHold200 = ex200 ? ex200.price / entry.price - 1 - 0.0252 : 0;

    // 2. Flow-decay exit: hold until either:
    //    - graduation (CompleteEvent)
    //    - maxHold = 1500 slots
    //    - stalled: no trade for 80 slots OR after 150 slots, no new peak in last 120 slots AND net flow over last 40 slots < -1.0 SOL
    //    - catastrophic breakdown: rq drops below 45% of entry rq (only if not near grad)
    const entrySlot = decSlot + 2;
    const endCap = m.completedSlot !== null ? Math.min(entrySlot + 1500, m.completedSlot) : entrySlot + 1500;
    let bestP = entry.price;
    let bestSlot = entrySlot;
    let lastSlot = entrySlot;
    let exitSlotFlow = endCap;
    let exitSlotSmart = endCap;

    // track rolling 40-slot net flow
    let fLeft = entryIdx;
    let fNet = 0;
    let fBuys = 0;
    let fSells = 0;
    for (let j = entryIdx + 1; j < m.pts.length; j++) {
      const pt = m.pts[j];
      if (pt.isBuy) { fNet += pt.qSol; fBuys++; } else { fNet -= pt.qSol; fSells++; }
      while (fLeft <= j && pt.slot - m.pts[fLeft].slot > 40) {
        const lp = m.pts[fLeft];
        if (lp.isBuy) { fNet -= lp.qSol; fBuys--; } else { fNet += lp.qSol; fSells--; }
        fLeft++;
      }
      if (pt.slot <= entrySlot) continue;
      if (exitSlotFlow === endCap && pt.slot - lastSlot >= 70) {
        exitSlotFlow = Math.min(lastSlot + 72, endCap);
      }
      if (exitSlotSmart === endCap && pt.slot - lastSlot >= 90) {
        exitSlotSmart = Math.min(lastSlot + 92, endCap);
      }
      if (pt.slot >= endCap) break;
      lastSlot = pt.slot;
      if (pt.price > bestP) { bestP = pt.price; bestSlot = pt.slot; }

      const held = pt.slot - entrySlot;
      if (exitSlotFlow === endCap) {
        // Exit if held >= 60, no new high for 90 slots, and selling dominates
        if ((held >= 60 && pt.slot - bestSlot >= 90 && fNet < -0.5) || (pt.rq < entry.rq * 0.55 && held >= 20)) {
          exitSlotFlow = Math.min(pt.slot + 2, endCap);
        }
      }
      if (exitSlotSmart === endCap) {
        // Smarter exit: give graduation runners (rq >= 45) huge room; exit slower/stalling coins when no new high for 120 slots & flow <= 0, OR extreme dump rq < 0.50*entry
        const stallLimit = pt.rq >= 45 ? 250 : 120;
        if ((held >= 80 && pt.slot - bestSlot >= stallLimit && fNet <= 0) || (pt.rq < entry.rq * 0.50 && fNet < -2.0)) {
          exitSlotSmart = Math.min(pt.slot + 2, endCap);
        }
      }
    }
    if (exitSlotFlow === endCap && endCap - lastSlot > 70) exitSlotFlow = Math.min(lastSlot + 72, endCap);
    if (exitSlotSmart === endCap && endCap - lastSlot > 90) exitSlotSmart = Math.min(lastSlot + 92, endCap);

    const exF = priceAt(m.pts, exitSlotFlow);
    const exS = priceAt(m.pts, exitSlotSmart);
    trades.push({
      q: quarterOf(decSlot),
      retHold200,
      retFlowExit: exF ? exF.price / entry.price - 1 - 0.0252 : 0,
      retSmartExit: exS ? exS.price / entry.price - 1 - 0.0252 : 0,
      rq: entry.rq,
      grad: m.completedSlot !== null,
    });
  }

  const avg = (fn: (t: any) => number) => trades.length ? (trades.reduce((s, t) => s + fn(t), 0) / trades.length * 100).toFixed(2) + '%' : '-';
  const sum = (fn: (t: any) => number) => (trades.reduce((s, t) => s + fn(t), 0) * 100).toFixed(1) + '%';
  const qs = [0, 1, 2, 3].map(q => {
    const sub = trades.filter(t => t.q === q);
    return sub.length ? `Q${q}:${(sub.reduce((s, t) => s + t.retSmartExit, 0) / sub.length * 100).toFixed(1)}%(${sub.length})` : `Q${q}:-(0)`;
  }).join(' ');
  const grads = trades.filter(t => t.grad).length;
  console.log(`${label.padEnd(36)} | n=${String(trades.length).padStart(3)} g=${grads} | h200:${avg(t=>t.retHold200).padStart(7)} flow:${avg(t=>t.retFlowExit).padStart(7)} smart:${avg(t=>t.retSmartExit).padStart(7)} sumS:${sum(t=>t.retSmartExit).padStart(7)} | smartQ: ${qs}`);
}

testOrganicWithFlowExit('rq>=5 h>=25 t3<=.38 f2<=.35 ub>=6', 5, 25, 0.38, 0.35, 6, 0.5);
testOrganicWithFlowExit('rq>=8 h>=30 t3<=.35 f2<=.30 ub>=6', 8, 30, 0.35, 0.30, 6, 0.5);
testOrganicWithFlowExit('rq>=10 h>=35 t3<=.35 f2<=.30 ub>=8', 10, 35, 0.35, 0.30, 8, 1.0);
testOrganicWithFlowExit('rq>=15 h>=40 t3<=.35 f2<=.30 ub>=8', 15, 40, 0.35, 0.30, 8, 1.0);
testOrganicWithFlowExit('rq>=20 h>=45 t3<=.35 f2<=.30 ub>=10', 20, 45, 0.35, 0.30, 10, 1.5);
testOrganicWithFlowExit('rq>=25 h>=45 t3<=.35 f2<=.35 ub>=10', 25, 45, 0.35, 0.35, 10, 1.5);
testOrganicWithFlowExit('rq>=30 h>=45 t3<=.35 f2<=.40 ub>=10', 30, 45, 0.35, 0.40, 10, 1.5);
testOrganicWithFlowExit('rq>=35 h>=45 t3<=.35 f2<=.45 ub>=10', 35, 45, 0.35, 0.45, 10, 1.5);
testOrganicWithFlowExit('rq>=35 h>=40 t3<=.35 f2<=.50 ub>=8', 35, 40, 0.35, 0.50, 8, 1.0);
testOrganicWithFlowExit('rq>=40 h>=40 t3<=.35 f2<=.50 ub>=8', 40, 40, 0.35, 0.50, 8, 1.0);
