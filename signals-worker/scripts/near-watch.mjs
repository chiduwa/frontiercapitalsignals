import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './near-model.json' with { type: 'json' };

const watch = createWatch({symbol:'NEAR', model});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
