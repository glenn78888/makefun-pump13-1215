import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

const dataDir = path.resolve('kit/dataset/events');
const files = fs.readdirSync(dataDir).filter(f => f.endsWith('.ndjson.gz')).sort();

interface MintStats {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  firstTime: number;
  lastTime: number;
  trades: number;
  buys: number;
  sells: number;
  maxRq: bigint;
  lastRq: bigint;
  completed: boolean;
  completeSlot: number | null;
  creator: string | null;
  users: Set<string>;
  feeBpsSum: number;
  creatorFeeBpsSum: number;
  maxPrice: number;
  firstPrice: number;
  lastPrice: number;
}

const mints = new Map<string, MintStats>();
let totalEvents = 0;
let createCount = 0;
let tradeCount = 0;
let completeCount = 0;
let minSlot = Infinity;
let maxSlot = -Infinity;
let minTime = Infinity;
let maxTime = -Infinity;
const feeBuckets = new Map<string, number>();

for (const file of files) {
  const full = path.join(dataDir, file);
  const stream = fs.createReadStream(full).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    totalEvents++;
    const ev = JSON.parse(line);
    const slot: number = ev.slot;
    const bt: number = ev.block_time ?? Number(ev.timestamp ?? 0);
    if (slot < minSlot) minSlot = slot;
    if (slot > maxSlot) maxSlot = slot;
    if (bt > 0) {
      if (bt < minTime) minTime = bt;
      if (bt > maxTime) maxTime = bt;
    }

    let ms = mints.get(ev.mint);
    if (!ms) {
      ms = {
        mint: ev.mint,
        createdSlot: null,
        firstSlot: slot,
        lastSlot: slot,
        firstTime: bt,
        lastTime: bt,
        trades: 0,
        buys: 0,
        sells: 0,
        maxRq: 0n,
        lastRq: 0n,
        completed: false,
        completeSlot: null,
        creator: ev.creator ?? null,
        users: new Set(),
        feeBpsSum: 0,
        creatorFeeBpsSum: 0,
        maxPrice: 0,
        firstPrice: 0,
        lastPrice: 0,
      };
      mints.set(ev.mint, ms);
    }
    if (slot > ms.lastSlot) ms.lastSlot = slot;
    if (bt > ms.lastTime) ms.lastTime = bt;

    if (ev.event === 'CreateEvent') {
      createCount++;
      ms.createdSlot = slot;
      ms.creator = ev.creator;
    } else if (ev.event === 'TradeEvent') {
      tradeCount++;
      ms.trades++;
      if (ev.is_buy) ms.buys++;
      else ms.sells++;
      const rq = BigInt(ev.real_quote_reserves);
      const vq = Number(ev.virtual_quote_reserves);
      const vt = Number(ev.virtual_token_reserves);
      const price = vt > 0 ? vq / vt : 0;
      if (ms.firstPrice === 0) ms.firstPrice = price;
      ms.lastPrice = price;
      if (price > ms.maxPrice) ms.maxPrice = price;
      if (rq > ms.maxRq) ms.maxRq = rq;
      ms.lastRq = rq;
      ms.users.add(ev.user);
      const fb = Number(ev.fee_basis_points);
      const cb = Number(ev.creator_fee_basis_points);
      ms.feeBpsSum += fb;
      ms.creatorFeeBpsSum += cb;
      const key = `${fb}+${cb}`;
      feeBuckets.set(key, (feeBuckets.get(key) ?? 0) + 1);
    } else if (ev.event === 'CompleteEvent') {
      completeCount++;
      ms.completed = true;
      ms.completeSlot = slot;
    }
  }
}

console.log(`Files: ${files.join(', ')}`);
console.log(`Total events: ${totalEvents} (Create: ${createCount}, Trade: ${tradeCount}, Complete: ${completeCount})`);
console.log(`Slots: ${minSlot}..${maxSlot} (span ${maxSlot - minSlot}), Time span: ${((maxTime - minTime) / 3600).toFixed(2)}h`);
console.log(`Total distinct mints: ${mints.size}`);

let createdInWindow = 0;
let rqOver1 = 0, rqOver5 = 0, rqOver10 = 0, rqOver20 = 0, rqOver40 = 0, rqOver60 = 0;
let completedFromCreated = 0;
for (const ms of mints.values()) {
  if (ms.createdSlot !== null) {
    createdInWindow++;
    if (ms.completed) completedFromCreated++;
  }
  const maxSol = Number(ms.maxRq) / 1e9;
  if (maxSol >= 1) rqOver1++;
  if (maxSol >= 5) rqOver5++;
  if (maxSol >= 10) rqOver10++;
  if (maxSol >= 20) rqOver20++;
  if (maxSol >= 40) rqOver40++;
  if (maxSol >= 60) rqOver60++;
}
console.log(`Created in window: ${createdInWindow}, completed: ${completedFromCreated}`);
console.log(`Max real_quote_reserves >= 1/5/10/20/40/60 SOL: ${rqOver1} / ${rqOver5} / ${rqOver10} / ${rqOver20} / ${rqOver40} / ${rqOver60}`);

console.log('Top fee_bps+creator_fee_bps buckets:');
const sortedFees = [...feeBuckets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
for (const [k, v] of sortedFees) {
  console.log(`  ${k}: ${v} (${((100 * v) / tradeCount).toFixed(2)}%)`);
}
