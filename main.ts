import { runBot } from './vendor/makefun-bot.ts';
import { OrganicMomentumStrategy } from './strategy.ts';

const strategy = new OrganicMomentumStrategy();

await runBot({
  onHello(state) {
    strategy.onHello(state);
  },
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
