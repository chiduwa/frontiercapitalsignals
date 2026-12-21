import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './near-model.json' with { type: 'json' };

const watch = createWatch({
  symbol: 'NEAR', digits: 3, model,
  past: { n: 527, reached: 79, failed: 278, expired: 170 }
});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
