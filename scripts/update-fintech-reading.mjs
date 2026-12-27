/**
 * Refreshes content/fintech-reading.json, the "Worth reading elsewhere" list on
 * /fintech, from the public feeds in scripts/lib/fintech-reading.mjs.
 * Uses no model and no API key. A source that fails keeps its last entries, so
 * one bad morning does not empty the list.
 * Run: node scripts/update-fintech-reading.mjs
 */
import RSSParser from "rss-parser";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { MAX_AGE_DAYS, READING_SOURCES, pickReading } from "./lib/fintech-reading.mjs";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../content/fintech-reading.json");
const parser = new RSSParser();

async function readSource(source, previous) {
  try {
    const res = await fetch(source.url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; FrontierCapitalSignals/1.0; +https://frontiercapitalsignals.com)" },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feed = await parser.parseString(await res.text());
    const picked = pickReading(source, feed.items ?? []);
    console.log(`${source.name}: ${picked.length} of ${feed.items?.length ?? 0} items kept`);
    return picked;
  } catch (err) {
    console.log(`::warning title=Reading list feed failed::${source.name} ${source.url}: ${err.message}`);
    const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 86400000).toISOString().slice(0, 10);
    return previous.filter((p) => p.source === source.name && p.date >= cutoff);
  }
}

const previous = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : [];
const lists = await Promise.all(READING_SOURCES.map((s) => readSource(s, previous)));
const reading = lists.flat().sort((a, b) => (a.date < b.date ? 1 : -1));
fs.writeFileSync(OUT, JSON.stringify(reading, null, 2) + "\n");
console.log(`Wrote ${reading.length} links.`);
// Idle keep-alive sockets would otherwise hold the process open.
process.exit(0);
