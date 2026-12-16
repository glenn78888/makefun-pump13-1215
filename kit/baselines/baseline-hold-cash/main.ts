// Baseline: hold cash. It never trades: every batch gets an empty reply, so its net PnL is exactly 0
// on any window. It is a house reference entry, shown on every leaderboard and never prize-eligible;
// "beat hold-cash" (the efficiency prize's bar) therefore means a positive net PnL.
//
// Laid out like an entrant's repository: run by the grader as `node /bot/main.ts` with this directory
// mounted at /bot, the SDK shim vendored beside it (vendor/makefun-bot.ts is a byte-identical copy of
// sdk/ts/makefun-bot.ts; tests/unit/baselines.test.ts keeps it so).

import { runBot } from './vendor/makefun-bot.ts';

await runBot({
  onBatch: () => [],
});
