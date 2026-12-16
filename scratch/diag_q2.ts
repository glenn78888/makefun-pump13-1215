import { loadAllEvents, runReplayOnEvents } from './sim_local.ts';

const events = await loadAllEvents();
const minSlot = events[0].slot, maxSlot = events[events.length - 1].slot;
const qSpan = Math.ceil((maxSlot - minSlot + 1) / 4);
const q2 = events.filter(e => Math.min(3, Math.floor((e.slot - minSlot) / qSpan)) === 2);

const rWith = await runReplayOnEvents('Q2_v2', q2, ['node', 'main.ts'], { seed: 102n });
const argNoB = JSON.stringify({ bundleGate: 0.38, minRqA: 6, pyrHighPct: 20, pyrMidPct: 11, maxPortPct: 72, targetMints: 0, scoutHoldSlots: 20 });
const rNoB = await runReplayOnEvents('Q2_noB', q2, ['node', 'scratch/v2_cand.ts', argNoB], { seed: 102n });

console.log(`Q2 with TierB: ${rWith.netPnlSol.toFixed(4)} SOL (qmints=${rWith.qualifyingMints})`);
console.log(`Q2 NO   TierB: ${rNoB.netPnlSol.toFixed(4)} SOL (qmints=${rNoB.qualifyingMints})`);

const allMints = new Set([...rWith.perMintPnl.keys(), ...rNoB.perMintPnl.keys()]);
const diffs = [...allMints].map(m => ({
  m,
  w: Number(rWith.perMintPnl.get(m) ?? 0n) / 1e9,
  n: Number(rNoB.perMintPnl.get(m) ?? 0n) / 1e9,
})).map(x => ({ ...x, d: x.w - x.n })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d));

console.log('\nBiggest per-mint PnL differences (withTierB - noTierB):');
for (const x of diffs.slice(0, 12)) {
  console.log(`  ${x.m.slice(0, 10)} | withB:${x.w.toFixed(4).padStart(8)} | noB:${x.n.toFixed(4).padStart(8)} | diff:${(x.d>=0?'+':'')+x.d.toFixed(4)}`);
}
