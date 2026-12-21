import { pathToFileURL } from 'node:url';
import { createWatch } from './perpetual-watch.mjs';
import model from './eth-model.json' with { type: 'json' };
import { context, summarize } from './watch-context.mjs';

const watch = createWatch({symbol:'ETH', model, context, summarize});
export const { checked, hourlyBand, forecast, reference, signal, settle, advance, statements, run } = watch;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await watch.main();
