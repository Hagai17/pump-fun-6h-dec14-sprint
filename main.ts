// Entry point: wire the strategy in strategy.ts to the replay protocol shim.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
