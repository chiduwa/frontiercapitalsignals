import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './near-model.json' with { type: 'json' };

const watch = createWatch({
  symbol: 'NEAR', digits: 3, model,
  replay: '79/527 alerts reached midpoint. Average move in that direction was -0.073% before costs.'
});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
