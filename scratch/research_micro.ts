import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

const dataDir = path.resolve('kit/dataset/events');
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();

const ixCounts = new Map<string, number>();
const createFields = { holderReward: 0, nonHolderReward: 0, tokenProg: new Map<string, number>(), depth: new Map<number, number>(), multiCreator: new Map<string, number>() };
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
    if (ev.event === 'TradeEvent') {
      ixCounts.set(ev.ix_name, (ixCounts.get(ev.ix_name) ?? 0) + 1);
    } else if (ev.event === 'CreateEvent') {
      if (ev.is_holder_reward) createFields.holderReward++; else createFields.nonHolderReward++;
      createFields.tokenProg.set(ev.token_program, (createFields.tokenProg.get(ev.token_program) ?? 0) + 1);
      createFields.depth.set(ev.depth, (createFields.depth.get(ev.depth) ?? 0) + 1);
      createFields.multiCreator.set(ev.creator, (createFields.multiCreator.get(ev.creator) ?? 0) + 1);
    }
  }
}

console.log('ix_name counts:', Object.fromEntries(ixCounts));
console.log('holder_reward:', createFields.holderReward, 'non:', createFields.nonHolderReward);
console.log('token_program:', Object.fromEntries(createFields.tokenProg));
console.log('depth:', Object.fromEntries(createFields.depth));
let serialCreators = 0, serialMints = 0;
for (const [c, n] of createFields.multiCreator) {
  if (n > 1) { serialCreators++; serialMints += n; }
}
console.log(`Serial creators (>1 coin in 24h): ${serialCreators} creators, ${serialMints} mints`);

// Check: For ALL mints that reached rq >= 10, compare ix_name share (buy_exact_sol_in vs buy), average buy size, holder count, seller count, etc.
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

// Check correlation of various features with 200-slot return at FIRST crossing of rq >= 10, 15, 25, 35
for (const th of [8, 15, 30]) {
  const rows: any[] = [];
  for (const [mint, evs] of eventsByMint) {
    let createdSlot = evs[0].slot, creator = '', completedSlot: number | null = null;
    const pts: any[] = [];
    for (const ev of evs) {
      if (ev.event === 'CreateEvent') { createdSlot = ev.slot; creator = ev.creator; }
      else if (ev.event === 'TradeEvent') {
        const rq = Number(ev.real_quote_reserves) / 1e9;
        const vq = Number(ev.virtual_quote_reserves);
        const vt = Number(ev.virtual_token_reserves);
        pts.push({ slot: ev.slot, rq, price: vq / vt, isBuy: ev.is_buy, qSol: Number(ev.quote_amount) / 1e9, tok: Number(ev.token_amount), user: ev.user, ix: ev.ix_name });
      } else if (ev.event === 'CompleteEvent') completedSlot = ev.slot;
    }
    const bal = new Map<string, number>();
    let buyCount = 0, sellCount = 0, exactSolBuys = 0, smallBuys = 0, bigBuys = 0;
    const buyers = new Set<string>(), sellers = new Set<string>();
    let hitIdx = -1;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.isBuy) {
        buyCount++; buyers.add(p.user);
        bal.set(p.user, (bal.get(p.user) ?? 0) + p.tok);
        if (p.ix === 'buy_exact_sol_in' || p.ix === 'buy_exact_quote_in') exactSolBuys++;
        if (p.qSol <= 0.3) smallBuys++;
        if (p.qSol >= 1.5) bigBuys++;
      } else {
        sellCount++; sellers.add(p.user);
        const nb = (bal.get(p.user) ?? 0) - p.tok;
        if (nb <= 1e-6) bal.delete(p.user); else bal.set(p.user, nb);
      }
      if (p.rq >= th) { hitIdx = i; break; }
    }
    if (hitIdx < 0) continue;
    const hitSlot = pts[hitIdx].slot;
    if (completedSlot !== null && completedSlot <= hitSlot + 2) continue;
    const entry = priceAt(pts, hitSlot + 2);
    if (!entry) continue;
    const t200 = completedSlot !== null ? Math.min(hitSlot + 202, completedSlot) : hitSlot + 202;
    const ex200 = priceAt(pts, t200);
    const ret200 = ex200 ? ex200.price / entry.price - 1 - 0.0252 : 0;

    let sum = 0, t1 = 0, t2 = 0, t3 = 0;
    for (const v of bal.values()) {
      sum += v;
      if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
      else if (v > t2) { t3 = t2; t2 = v; }
      else if (v > t3) { t3 = v; }
    }
    const top3 = sum > 0 ? (t1 + t2 + t3) / sum : 1;
    const exactSolShare = buyCount > 0 ? exactSolBuys / buyCount : 0;
    const smallBuyShare = buyCount > 0 ? smallBuys / buyCount : 0;
    const sellToBuyUsers = buyers.size > 0 ? sellers.size / buyers.size : 0;
    rows.push({ q: quarterOf(hitSlot), ret200, top3, holders: bal.size, exactSolShare, smallBuyShare, bigBuys, sellToBuyUsers, age: hitSlot - createdSlot, grad: completedSlot !== null });
  }
  console.log(`\n=== FEATURE CUTS AT RQ >= ${th} SOL (n=${rows.length}) ===`);
  const rep = (name: string, f: (r: any) => boolean) => {
    const sub = rows.filter(f);
    if (sub.length < 5) return;
    const avg = (sub.reduce((s, r) => s + r.ret200, 0) / sub.length * 100).toFixed(2) + '%';
    const qs = [0, 1, 2, 3].map(q => {
      const sq = sub.filter(r => r.q === q);
      return sq.length ? `Q${q}:${(sq.reduce((s, r) => s + r.ret200, 0) / sq.length * 100).toFixed(1)}%(${sq.length})` : `Q${q}:-(0)`;
    }).join(' ');
    console.log(`  ${name.padEnd(32)} | n=${String(sub.length).padStart(3)} | r200=${avg.padStart(7)} | ${qs}`);
  };
  rep('ALL', () => true);
  rep('exactSolShare >= 0.50', r => r.exactSolShare >= 0.50);
  rep('exactSolShare < 0.25', r => r.exactSolShare < 0.25);
  rep('smallBuyShare >= 0.65', r => r.smallBuyShare >= 0.65);
  rep('smallBuyShare < 0.40', r => r.smallBuyShare < 0.40);
  rep('bigBuys == 0', r => r.bigBuys === 0);
  rep('bigBuys >= 3', r => r.bigBuys >= 3);
  rep('holders >= 30 & top3 <= 0.35', r => r.holders >= 30 && r.top3 <= 0.35);
  rep('holders >= 30 & smallB>=.6', r => r.holders >= 30 && r.smallBuyShare >= 0.60);
  rep('holders >= 30 & exactSol>=.4', r => r.holders >= 30 && r.exactSolShare >= 0.40);
  rep('sellToBuyUsers < 0.35', r => r.sellToBuyUsers < 0.35);
  rep('sellToBuyUsers >= 0.60', r => r.sellToBuyUsers >= 0.60);
  rep('top3<=.35 & exactSol>=.35', r => r.top3 <= 0.35 && r.exactSolShare >= 0.35);
  rep('top3<=.35 & smallBuy>=.65', r => r.top3 <= 0.35 && r.smallBuyShare >= 0.65);
}
