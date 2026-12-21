import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './xlm-model.json' with { type: 'json' };
import { context, summarize } from './xlm-context.mjs';

const watch = createWatch({
  symbol: 'XLM', digits: 5, model, context, summarize,
  replay: '74/495 alerts reached midpoint. Average move in that direction was -0.028% before costs.'
});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
