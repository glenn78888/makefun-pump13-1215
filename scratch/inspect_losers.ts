import { loadAllEvents } from './sim_local.ts';

const events = await loadAllEvents();
const targets = new Set([
  'H8XTvPQ5fx', '6Z5BAVCx57', 'BCJc5vVKfq', '26wNSXDKgT', 'Hcn2xSZNQ2', // worst 5
  'Hhcck7SDvK', 'C5Wm8Y9tVb', 'AVGnvQCtRc', '6MVWPQwr2Y', 'mb9PoUuicZ', // best 5
]);

const byPrefix = new Map<string, any[]>();
for (const e of events) {
  const pref = e.mint.slice(0, 10);
  if (targets.has(pref)) {
    let a = byPrefix.get(pref);
    if (!a) { a = []; byPrefix.set(pref, a); }
    a.push(e);
  }
}

for (const [pref, evs] of byPrefix) {
  const isWin = ['Hhcck7SDvK', 'C5Wm8Y9tVb', 'AVGnvQCtRc', '6MVWPQwr2Y', 'mb9PoUuicZ'].includes(pref);
  let created = evs[0].slot;
  let creator = '';
  const bal = new Map<string, bigint>();
  let totalVol = 0n, f2Vol = 0n;
  let buys = 0, sells = 0, smallB = 0;
  let maxRq = 0, maxRqSlot = 0;
  const checkpoints: string[] = [];
  const hit = new Set<number>();

  for (const e of evs) {
    if (e.event === 'CreateEvent') { created = e.slot; creator = e.creator; }
    else if (e.event === 'TradeEvent') {
      const q = BigInt(e.quote_amount);
      const t = BigInt(e.token_amount);
      const rq = Number(e.real_quote_reserves) / 1e9;
      totalVol += q;
      if (e.slot <= created + 2) f2Vol += q;
      const pb = bal.get(e.user) ?? 0n;
      if (e.is_buy) { buys++; if (q <= 300_000_000n) smallB++; bal.set(e.user, pb + t); }
      else { sells++; if (t >= pb) bal.delete(e.user); else bal.set(e.user, pb - t); }
      if (rq > maxRq) { maxRq = rq; maxRqSlot = e.slot; }

      for (const th of [10, 20, 35, 50]) {
        if (rq >= th && !hit.has(th)) {
          hit.add(th);
          let sum = 0n, t1 = 0n, t2 = 0n, t3 = 0n;
          for (const v of bal.values()) {
            sum += v;
            if (v > t1) { t3 = t2; t2 = t1; t1 = v; }
            else if (v > t2) { t3 = t2; t2 = v; }
            else if (v > t3) { t3 = v; }
          }
          const top3 = sum > 0n ? Number(t1 + t2 + t3) / Number(sum) : 1;
          checkpoints.push(`@${th}SOL(age=${e.slot - created},h=${bal.size},t3=${(top3*100).toFixed(0)}%,b/s=${buys}/${sells})`);
        }
      }
    }
  }
  const lastEv = evs[evs.length - 1];
  const lastRq = lastEv.real_quote_reserves ? (Number(lastEv.real_quote_reserves) / 1e9).toFixed(1) : 'COMP';
  console.log(`${isWin ? 'WIN ' : 'LOSS'} ${pref} | maxRq=${maxRq.toFixed(1)}@+${maxRqSlot - created} lastRq=${lastRq} f2=${(Number(f2Vol)/Math.max(1,Number(totalVol))*100).toFixed(0)}% | ${checkpoints.join(' -> ')}`);
}
