import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './xlm-model.json' with { type: 'json' };
import { context, summarize } from './xlm-context.mjs';

const watch = createWatch({
  symbol: 'XLM', digits: 5, model, context, summarize,
  past: { n: 495, reached: 74, failed: 259, expired: 162 }
});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
