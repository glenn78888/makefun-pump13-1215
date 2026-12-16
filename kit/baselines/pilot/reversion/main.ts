// agent.fun pilot-pumpfun-replay entry: mean reversion after a drawdown (see STRATEGY.md).
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored byte for byte in vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
