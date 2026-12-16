import { loadAllEvents } from './sim_local.ts';

const events = await loadAllEvents();
const targets = new Set([
  'H8XTvPQ5fx', '6Z5BAVCx57', 'BCJc5vVKfq', '26wNSXDKgT', 'Hcn2xSZNQ2', '35Wnz882ro', 'ERMb11XsF3', // worst 7
  'Hhcck7SDvK', 'C5Wm8Y9tVb', 'AVGnvQCtRc', '6MVWPQwr2Y', 'mb9PoUuicZ', '52frC8om59', '5PSUMkENDX', // best 7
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
  const isWin = ['Hhcck7SDvK', 'C5Wm8Y9tVb', 'AVGnvQCtRc', '6MVWPQwr2Y', 'mb9PoUuicZ', '52frC8om59', '5PSUMkENDX'].includes(pref);
  let created = evs[0].slot;
  const bal = new Map<string, bigint>();
  const slot01Buyers = new Set<string>();
  const sameSlotCounts = new Map<number, number>();
  let maxSlotBuyers = 0;
  let slot01RqMax = 0;
  const hit = new Set<number>();
  const cps: string[] = [];

  for (const e of evs) {
    if (e.event === 'CreateEvent') created = e.slot;
    else if (e.event === 'TradeEvent') {
      const t = BigInt(e.token_amount);
      const rq = Number(e.real_quote_reserves) / 1e9;
      const pb = bal.get(e.user) ?? 0n;
      if (e.is_buy) {
        bal.set(e.user, pb + t);
        if (e.slot <= created + 1) {
          slot01Buyers.add(e.user);
          if (rq > slot01RqMax) slot01RqMax = rq;
        }
        const c = (sameSlotCounts.get(e.slot) ?? 0) + 1;
        sameSlotCounts.set(e.slot, c);
        if (c > maxSlotBuyers) maxSlotBuyers = c;
      } else {
        if (t >= pb) bal.delete(e.user); else bal.set(e.user, pb - t);
      }

      for (const th of [15, 30, 45]) {
        if (rq >= th && !hit.has(th)) {
          hit.add(th);
          let sum = 0n, bSum = 0n;
          for (const [u, v] of bal) {
            sum += v;
            if (slot01Buyers.has(u)) bSum += v;
          }
          const bShare = sum > 0n ? (Number(bSum) / Number(sum) * 100).toFixed(0) : '0';
          cps.push(`@${th}SOL(bHeld=${bShare}%,h=${bal.size})`);
        }
      }
    }
  }
  console.log(`${isWin ? 'WIN ' : 'LOSS'} ${pref} | s01Buyers=${String(slot01Buyers.size).padStart(2)} s01Rq=${slot01RqMax.toFixed(1).padStart(5)} | ${cps.join(' ')}`);
}
