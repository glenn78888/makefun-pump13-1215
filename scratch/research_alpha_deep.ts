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
const allEvents: Ev[] = [];
const eventsByMint = new Map<string, Ev[]>();
let minSlot = Infinity, maxSlot = -Infinity;

for (const file of files) {
  const stream = fs.createReadStream(path.join(dataDir, file)).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const ev: Ev = JSON.parse(line);
    allEvents.push(ev);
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

const mintMap = new Map<string, MintInfo>();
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
  if (pts.length > 0) mintMap.set(mint, { mint, createdSlot, creator, completedSlot, pts });
}

function priceAt(pts: Pt[], targetSlot: number): Pt | null {
  let lo = 0, hi = pts.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (pts[m].slot <= targetSlot) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans >= 0 ? pts[ans] : null;
}

// =========================================================================
// FAMILY 1: STRICTLY CAUSAL SMART-MONEY WALLET TRACKING (RESET EACH QUARTER!)
// =========================================================================
console.log('=== FAMILY 1: ONLINE SMART-MONEY WALLET REPUTATION (RESET EACH 6H QUARTER) ===');
for (const minPriorWins of [2, 3, 4]) {
  for (const minPriorWinRate of [0.55, 0.65, 0.75]) {
    const r30: number[] = [], r100: number[] = [], r250: number[] = [];
    const qR = [[], [], [], []] as number[][];
    const seenMints = new Set<string>();

    for (let q = 0; q < 4; q++) {
      const qStart = minSlot + q * qSize;
      const qEnd = qStart + qSize;
      // Wallet stats tracked causally within quarter q:
      // On each mint, track wallet's spent SOL, received SOL; when wallet sells out or mint ends, record PnL
      const wSpent = new Map<string, Map<string, number>>(); // user -> (mint -> solSpent)
      const wRecv = new Map<string, Map<string, number>>();
      const wWins = new Map<string, number>();
      const wLosses = new Map<string, number>();
      const wPnl = new Map<string, number>();
      const wClosed = new Set<string>(); // `${user}:${mint}`

      for (const ev of allEvents) {
        if (ev.slot < qStart || ev.slot >= qEnd) continue;
        if (ev.event !== 'TradeEvent') continue;
        const u = ev.user!;
        const m = ev.mint;
        const qSol = Number(ev.quote_amount) / 1e9;
        const rq = Number(ev.real_quote_reserves) / 1e9;

        if (ev.is_buy) {
          // Check if u is a "smart wallet" BEFORE updating
          const wins = wWins.get(u) ?? 0;
          const losses = wLosses.get(u) ?? 0;
          const tot = wins + losses;
          const pnl = wPnl.get(u) ?? 0;
          if (wins >= minPriorWins && tot > 0 && wins / tot >= minPriorWinRate && pnl > 0.5 && qSol >= 0.3 && rq >= 3 && !seenMints.has(`${q}:${m}`)) {
            const mi = mintMap.get(m);
            if (mi && (mi.completedSlot === null || mi.completedSlot > ev.slot + 2)) {
              const entry = priceAt(mi.pts, ev.slot + 2);
              if (entry && entry.price > 0) {
                seenMints.add(`${q}:${m}`);
                const retAt = (h: number) => {
                  const t = mi.completedSlot !== null ? Math.min(ev.slot + 2 + h, mi.completedSlot) : ev.slot + 2 + h;
                  const ex = priceAt(mi.pts, t);
                  return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
                };
                const v30 = retAt(30), v100 = retAt(100), v250 = retAt(250);
                r30.push(v30); r100.push(v100); r250.push(v250);
                qR[q].push(v100);
              }
            }
          }
          let ms = wSpent.get(u);
          if (!ms) { ms = new Map(); wSpent.set(u, ms); }
          ms.set(m, (ms.get(m) ?? 0) + qSol);
        } else {
          let mr = wRecv.get(u);
          if (!mr) { mr = new Map(); wRecv.set(u, mr); }
          mr.set(m, (mr.get(m) ?? 0) + qSol);
          const spent = wSpent.get(u)?.get(m) ?? 0;
          const recv = mr.get(m)!;
          const key = `${u}:${m}`;
          if (spent >= 0.2 && !wClosed.has(key) && recv > 0) {
            // Mark first profit/loss realization when recv >= spent * 1.1 or sell happened
            if (recv >= spent * 1.15) {
              wClosed.add(key);
              wWins.set(u, (wWins.get(u) ?? 0) + 1);
              wPnl.set(u, (wPnl.get(u) ?? 0) + (recv - spent));
            } else if (qSol >= spent * 0.5 && recv < spent * 0.95) {
              wClosed.add(key);
              wLosses.set(u, (wLosses.get(u) ?? 0) + 1);
              wPnl.set(u, (wPnl.get(u) ?? 0) + (recv - spent));
            }
          }
        }
      }
    }
    const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
    const qStr = qR.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
    console.log(`wins>=${minPriorWins} wr>=${(minPriorWinRate*100).toFixed(0)}% | n=${String(r100.length).padStart(3)} | r30:${avg(r30).padStart(7)} r100:${avg(r100).padStart(7)} r250:${avg(r250).padStart(7)} | ${qStr}`);
  }
}

// =========================================================================
// FAMILY 2: FRESH-BUYER INFLOW VELOCITY & HOLDER GROWTH (NO PEAK CHASING vs MOMENTUM)
// =========================================================================
console.log('\n=== FAMILY 2: NEW-WALLET INFLOW SURGE + LOW CONCENTRATION (FIRST ENTRY PER MINT) ===');
for (const minRq of [4, 8, 15, 25, 40]) {
  for (const minNewBuyers of [8, 12, 18, 25]) {
    const r50: number[] = [], r150: number[] = [], r300: number[] = [], rEnd: number[] = [];
    const qR = [[], [], [], []] as number[][];
    let grads = 0;

    for (const mi of mintMap.values()) {
      const bal = new Map<string, number>();
      const everBought = new Set<string>();
      const newBuyerSlots: number[] = []; // slots of first-time buyers
      let left = 0;
      let triggered = false;

      for (let i = 0; i < mi.pts.length; i++) {
        const p = mi.pts[i];
        if (p.isBuy) {
          bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
          if (!everBought.has(p.user)) {
            everBought.add(p.user);
            newBuyerSlots.push(p.slot);
          }
        } else {
          const nb = (bal.get(p.user) ?? 0) - p.tok;
          if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
        }
        while (left < newBuyerSlots.length && p.slot - newBuyerSlots[left] > 25) left++;
        const recentNew = newBuyerSlots.length - left;

        if (triggered) break;
        if (p.rq < minRq || p.rq > 80) continue;
        if (p.slot - mi.createdSlot < 10) continue; // skip initial launch bundle slots
        if (recentNew < minNewBuyers) continue;
        if (bal.size < 25) continue;

        let sum = 0, t1 = 0, t2 = 0, t3 = 0;
        for (const v of bal.values()) {
          sum += v;
          if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
          else if (v > t2) { t3 = t2; t2 = v; }
          else if (v > t3) { t3 = v; }
        }
        if (sum <= 0) continue;
        if ((t1 + t2 + t3) / sum > 0.35) continue;
        if ((bal.get(mi.creator) ?? 0) / sum > 0.08) continue;

        if (mi.completedSlot !== null && mi.completedSlot <= p.slot + 2) break;
        const entry = priceAt(mi.pts, p.slot + 2);
        if (!entry || entry.price <= 0) break;
        triggered = true;
        if (mi.completedSlot !== null) grads++;

        const retAt = (h: number) => {
          const t = mi.completedSlot !== null ? Math.min(p.slot + 2 + h, mi.completedSlot) : p.slot + 2 + h;
          const ex = priceAt(mi.pts, t);
          return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
        };
        const v50 = retAt(50), v150 = retAt(150), v300 = retAt(300), vEnd = retAt(2000);
        r50.push(v50); r150.push(v150); r300.push(v300); rEnd.push(vEnd);
        qR[quarterOf(p.slot)].push(v150);
      }
    }
    if (r150.length < 8) continue;
    const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
    const qStr = qR.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
    console.log(`rq>=${String(minRq).padStart(2)} newB25>=${String(minNewBuyers).padStart(2)} | n=${String(r150.length).padStart(3)} g=${String(grads).padStart(2)} | r50:${avg(r50).padStart(7)} r150:${avg(r150).padStart(7)} r300:${avg(r300).padStart(7)} r2k:${avg(rEnd).padStart(7)} | 150sQ: ${qStr}`);
  }
}

// =========================================================================
// FAMILY 3: BUYER-TO-SELLER RATIO + SUSTAINED HOLDER ACCUMULATION (SLOW ORGANIC GRIND!)
// =========================================================================
console.log('\n=== FAMILY 3: SUSTAINED ORGANIC GRIND (age>=30, holders growing, low top3, positive net flow) ===');
for (const minAge of [30, 80, 200]) {
  for (const minRq of [5, 10, 20, 35]) {
    const r100: number[] = [], r250: number[] = [], r500: number[] = [];
    const qR = [[], [], [], []] as number[][];
    let grads = 0;

    for (const mi of mintMap.values()) {
      const bal = new Map<string, number>();
      const holderHist: { slot: number; h: number; rq: number }[] = [];
      let triggered = false;

      for (let i = 0; i < mi.pts.length; i++) {
        const p = mi.pts[i];
        if (p.isBuy) bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
        else {
          const nb = (bal.get(p.user) ?? 0) - p.tok;
          if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
        }
        holderHist.push({ slot: p.slot, h: bal.size, rq: p.rq });
        if (triggered) break;
        if (p.slot - mi.createdSlot < minAge) continue;
        if (p.rq < minRq || p.rq > 78) continue;
        if (bal.size < 35) continue;

        // Check holder count & rq grew over last 40 slots
        let prev = holderHist[0];
        for (let k = holderHist.length - 1; k >= 0; k--) {
          if (p.slot - holderHist[k].slot >= 30) { prev = holderHist[k]; break; }
        }
        if (bal.size - prev.h < 6) continue;
        if (p.rq - prev.rq < 1.5) continue;

        let sum = 0, t1 = 0, t2 = 0, t3 = 0;
        for (const v of bal.values()) {
          sum += v;
          if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
          else if (v > t2) { t3 = t2; t2 = v; }
          else if (v > t3) { t3 = v; }
        }
        if (sum <= 0) continue;
        if ((t1 + t2 + t3) / sum > 0.32) continue;
        if ((bal.get(mi.creator) ?? 0) / sum > 0.05) continue;

        if (mi.completedSlot !== null && mi.completedSlot <= p.slot + 2) break;
        const entry = priceAt(mi.pts, p.slot + 2);
        if (!entry || entry.price <= 0) break;
        triggered = true;
        if (mi.completedSlot !== null) grads++;

        const retAt = (h: number) => {
          const t = mi.completedSlot !== null ? Math.min(p.slot + 2 + h, mi.completedSlot) : p.slot + 2 + h;
          const ex = priceAt(mi.pts, t);
          return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
        };
        const v100 = retAt(100), v250 = retAt(250), v500 = retAt(500);
        r100.push(v100); r250.push(v250); r500.push(v500);
        qR[quarterOf(p.slot)].push(v250);
      }
    }
    if (r250.length < 8) continue;
    const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
    const qStr = qR.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
    console.log(`age>=${String(minAge).padStart(3)} rq>=${String(minRq).padStart(2)} | n=${String(r250.length).padStart(3)} g=${String(grads).padStart(2)} | r100:${avg(r100).padStart(7)} r250:${avg(r250).padStart(7)} r500:${avg(r500).padStart(7)} | 250sQ: ${qStr}`);
  }
}

// =========================================================================
// FAMILY 4: VERY EARLY NON-BUNDLED ORGANIC LAUNCHES (age 1..20, many tiny buyers, low top1)
// =========================================================================
console.log('\n=== FAMILY 4: EARLY NON-BUNDLED ORGANIC LAUNCHES (age 2..60, rq 1..15) ===');
for (const minHold of [10, 15, 20, 25]) {
  for (const maxTop1 of [0.12, 0.16, 0.22]) {
    const r30: number[] = [], r100: number[] = [], r300: number[] = [];
    const qR = [[], [], [], []] as number[][];
    let grads = 0;

    for (const mi of mintMap.values()) {
      const bal = new Map<string, number>();
      let triggered = false;
      for (let i = 0; i < mi.pts.length; i++) {
        const p = mi.pts[i];
        if (p.isBuy) bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
        else {
          const nb = (bal.get(p.user) ?? 0) - p.tok;
          if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
        }
        if (triggered) break;
        const age = p.slot - mi.createdSlot;
        if (age < 2 || age > 60) continue;
        if (p.rq < 1.5 || p.rq > 15) continue;
        if (bal.size < minHold) continue;

        let sum = 0, t1 = 0, t2 = 0, t3 = 0;
        for (const v of bal.values()) {
          sum += v;
          if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
          else if (v > t2) { t3 = t2; t2 = v; }
          else if (v > t3) { t3 = v; }
        }
        if (sum <= 0) continue;
        if (t1 / sum > maxTop1) continue;
        if ((t1 + t2 + t3) / sum > maxTop1 * 2.5) continue;

        if (mi.completedSlot !== null && mi.completedSlot <= p.slot + 2) break;
        const entry = priceAt(mi.pts, p.slot + 2);
        if (!entry || entry.price <= 0) break;
        triggered = true;
        if (mi.completedSlot !== null) grads++;

        const retAt = (h: number) => {
          const t = mi.completedSlot !== null ? Math.min(p.slot + 2 + h, mi.completedSlot) : p.slot + 2 + h;
          const ex = priceAt(mi.pts, t);
          return ex ? ex.price / entry.price - 1 - 0.0252 : 0;
        };
        const v30 = retAt(30), v100 = retAt(100), v300 = retAt(300);
        r30.push(v30); r100.push(v100); r300.push(v300);
        qR[quarterOf(p.slot)].push(v100);
      }
    }
    if (r100.length < 8) continue;
    const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length * 100).toFixed(2) + '%' : '-';
    const qStr = qR.map((a, q) => `Q${q}:${avg(a)}(${a.length})`).join(' ');
    console.log(`hold>=${String(minHold).padStart(2)} t1<=${maxTop1.toFixed(2)} | n=${String(r100.length).padStart(3)} g=${String(grads).padStart(2)} | r30:${avg(r30).padStart(7)} r100:${avg(r100).padStart(7)} r300:${avg(r300).padStart(7)} | 100sQ: ${qStr}`);
  }
}
