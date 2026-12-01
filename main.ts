import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_SETTINGS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_SETTINGS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
