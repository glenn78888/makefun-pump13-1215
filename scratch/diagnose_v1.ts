import { loadAllEvents, runReplayOnEvents } from './sim_local.ts';

const events = await loadAllEvents();
const res = await runReplayOnEvents('Diag24h', events, ['node', 'main.ts'], { seed: 42n });

// Collect per-mint stats from events
const mintMeta = new Map<string, { maxRq: number; completed: boolean; trades: number; firstSlot: number }>();
for (const e of events) {
  let m = mintMeta.get(e.mint);
  if (!m) { m = { maxRq: 0, completed: false, trades: 0, firstSlot: e.slot }; mintMeta.set(e.mint, m); }
  if (e.event === 'TradeEvent') {
    m.trades++;
    const rq = Number(e.real_quote_reserves) / 1e9;
    if (rq > m.maxRq) m.maxRq = rq;
  } else if (e.event === 'CompleteEvent') m.completed = true;
}

const entries = [...res.perMintPnl.entries()].map(([mint, pnl]) => ({
  mint,
  pnlSol: Number(pnl) / 1e9,
  meta: mintMeta.get(mint)!,
}));
entries.sort((a, b) => a.pnlSol - b.pnlSol);

console.log(`Total traded mints: ${entries.length}, Net PnL: ${res.netPnlSol.toFixed(4)} SOL`);
console.log('\n--- WORST 15 LOSING MINTS ---');
for (const e of entries.slice(0, 15)) {
  console.log(`  ${e.mint.slice(0, 10)} | PnL: ${e.pnlSol.toFixed(4).padStart(8)} SOL | maxRq: ${e.meta.maxRq.toFixed(1).padStart(5)} | grad: ${e.meta.completed ? 'Y' : 'N'} | trades: ${e.meta.trades}`);
}

console.log('\n--- BEST 15 WINNING MINTS ---');
for (const e of entries.slice(-15).reverse()) {
  console.log(`  ${e.mint.slice(0, 10)} | PnL: +${e.pnlSol.toFixed(4).padStart(7)} SOL | maxRq: ${e.meta.maxRq.toFixed(1).padStart(5)} | grad: ${e.meta.completed ? 'Y' : 'N'} | trades: ${e.meta.trades}`);
}

// Histogram of PnL buckets
let bigWin = 0, smallWin = 0, smallLoss = 0, medLoss = 0, bigLoss = 0;
let sumBigWin = 0, sumSmallWin = 0, sumSmallLoss = 0, sumMedLoss = 0, sumBigLoss = 0;
for (const e of entries) {
  if (e.pnlSol >= 0.3) { bigWin++; sumBigWin += e.pnlSol; }
  else if (e.pnlSol > 0) { smallWin++; sumSmallWin += e.pnlSol; }
  else if (e.pnlSol > -0.1) { smallLoss++; sumSmallLoss += e.pnlSol; }
  else if (e.pnlSol > -0.5) { medLoss++; sumMedLoss += e.pnlSol; }
  else { bigLoss++; sumBigLoss += e.pnlSol; }
}
console.log('\n--- PNL DISTRIBUTION ---');
console.log(`  Big Win (>= +0.3 SOL):     ${bigWin} mints, sum = +${sumBigWin.toFixed(4)} SOL`);
console.log(`  Small Win (0 .. +0.3):     ${smallWin} mints, sum = +${sumSmallWin.toFixed(4)} SOL`);
console.log(`  Small Loss (-0.1 .. 0):    ${smallLoss} mints, sum = ${sumSmallLoss.toFixed(4)} SOL`);
console.log(`  Med Loss (-0.5 .. -0.1):   ${medLoss} mints, sum = ${sumMedLoss.toFixed(4)} SOL`);
console.log(`  Big Loss (< -0.5 SOL):     ${bigLoss} mints, sum = ${sumBigLoss.toFixed(4)} SOL`);
