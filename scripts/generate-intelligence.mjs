/**
 * Daily intelligence generation script.
 * Fetches Africa investment news from RSS, rewrites with Gemini, saves as Markdown.
 * IndexNow submission happens after the deploy (scripts/indexnow-after-deploy.mjs),
 * once the new URLs actually return 200.
 * Run: node scripts/generate-intelligence.mjs
 * Requires: GOOGLE_AI_API_KEY in environment.
 */

import { GoogleGenerativeAI } from "@google/generative-ai";
import RSSParser from "rss-parser";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import os from "os";
import { countriesWithoutFeed, interleaveByCountry, sameStory } from "./lib/intel-sources.mjs";
import { isFintech } from "./lib/fintech.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.join(__dirname, "../content/intelligence");

if (!fs.existsSync(CONTENT_DIR)) fs.mkdirSync(CONTENT_DIR, { recursive: true });

if (!process.env.GOOGLE_AI_API_KEY) {
  console.error("Error: GOOGLE_AI_API_KEY is not set. Exiting.");
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_AI_API_KEY);

// gemini-2.5-flash has its own free-tier quota bucket separate from gemini-2.0-flash
const PRIMARY_MODEL = "gemini-2.5-flash";
const FALLBACK_MODEL = "gemini-2.0-flash-lite";

const parser = new RSSParser({
  timeout: 10000,
  headers: { "User-Agent": "Mozilla/5.0 (compatible; FrontierCapitalSignals/1.0; +https://frontiercapitalsignals.com)" },
});

const SITE = "https://frontiercapitalsignals.com";
const INDEXNOW_KEY = "fcs3902425740540825";

// Minimum posts to generate before calling the run successful
const MIN_NEW_POSTS = 3;
// Skip generation if today already has this many posts (prevents quota waste on re-runs)
const SKIP_IF_TODAY_HAS = 5;

// Two feeds for each covered country plus two pan-African ones. Checked
// 2026-10-15: Citi Business News stopped serving RSS, The B&FT's feed 404s,
// The Africa Report answers 403 and IT News Africa's XML no longer parses,
// so Ghana had no working source; Kenya and Uganda never had one.
const SOURCES = [
  { url: "https://www.myjoyonline.com/business/feed/", country: "Ghana", name: "MyJoyOnline Business" },
  { url: "https://thehighstreetjournal.com/feed/", country: "Ghana", name: "The High Street Journal" },
  { url: "https://businessday.ng/feed/", country: "Nigeria", name: "BusinessDay" },
  { url: "https://www.premiumtimesng.com/feed", country: "Nigeria", name: "Premium Times" },
  { url: "https://www.capitalfm.co.ke/business/feed/", country: "Kenya", name: "Capital FM Business" },
  { url: "https://www.standardmedia.co.ke/rss/business.php", country: "Kenya", name: "The Standard" },
  { url: "https://www.nyasatimes.com/feed/", country: "Malawi", name: "Nyasa Times" },
  { url: "https://malawi24.com/feed/", country: "Malawi", name: "Malawi24" },
  { url: "https://www.independent.co.ug/feed/", country: "Uganda", name: "The Independent (Uganda)" },
  { url: "https://nilepost.co.ug/feed", country: "Uganda", name: "Nile Post" },
  { url: "https://africabriefing.com/feed/", country: "Africa", name: "Africa Briefing" },
  { url: "https://techcabal.com/feed/", country: "Africa", name: "TechCabal" },
  // Fintech lane (checked 2026-12-27), for the /fintech page. Only items that
  // pass isFintech() are taken, so these feeds' other stories cost no quota.
  { url: "https://techcabal.com/category/fintech/feed/", country: "Africa", name: "TechCabal", lane: "Fintech" },
  { url: "https://weetracker.com/feed/", country: "Africa", name: "WeeTracker", lane: "Fintech" },
  { url: "https://disruptafrica.com/feed/", country: "Africa", name: "Disrupt Africa", lane: "Fintech" },
  { url: "https://fintechnews.africa/feed/", country: "Africa", name: "Fintech News Africa", lane: "Fintech" },
];

// Newest items read from each feed, and the most briefs any one country gets
// in a day (see scripts/lib/intel-sources.mjs).
const ITEMS_PER_SOURCE = 5;
const ITEMS_SCANNED_PER_SOURCE = 40;
const MAX_PER_COUNTRY_PER_DAY = 4;
const LANE_CAPS = { Fintech: 3 };

// Items older than this are news someone has already acted on.
const MAX_ITEM_AGE_HOURS = 72;

const INVESTMENT_KEYWORDS = [
  "investment", "infrastructure", "energy", "mining", "concession", "tender",
  "procurement", "fintech", "startup", "funding", "PPP", "renewable", "oil",
  "gas", "agriculture", "port", "road", "railway", "power", "electricity",
  "solar", "bond", "FDI", "foreign direct", "project finance", "economy",
  "GDP", "export", "trade", "regulation",
];

// Whole words only, with plurals: substring matching let "port" match
// "sport", "report" and "support", "oil" match "turmoil", "gas" match "Vegas",
// so football and court stories were briefed as investment signals. "million"
// and "billion" are gone as triggers: a sum of money alone is not a business
// or policy event.
const KEYWORD_PATTERNS = INVESTMENT_KEYWORDS.map(
  (kw) => new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:s|es)?\\b`, "i"),
);

function isRelevant(item) {
  const text = `${item.title ?? ""} ${item.contentSnippet ?? ""}`;
  return KEYWORD_PATTERNS.some((re) => re.test(text));
}

function isFresh(item) {
  const published = Date.parse(item.isoDate ?? item.pubDate ?? "");
  if (Number.isNaN(published)) return true; // undated items are judged by the model and dedupe
  return Date.now() - published <= MAX_ITEM_AGE_HOURS * 3600 * 1000;
}

function normalizeUrl(link) {
  try {
    const u = new URL(link);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$/i.test(k)) u.searchParams.delete(k);
    return u.toString().replace(/\/$/, "");
  } catch {
    return (link ?? "").trim();
  }
}

// Source URLs already briefed, from every stored post's frontmatter.
function knownSourceUrls() {
  const seen = new Set();
  for (const f of fs.readdirSync(CONTENT_DIR).filter((n) => n.endsWith(".md"))) {
    const m = fs.readFileSync(path.join(CONTENT_DIR, f), "utf8").match(/^sourceUrl:\s*"([^"]+)"/m);
    if (m) seen.add(normalizeUrl(m[1]));
  }
  return seen;
}

// Headlines of the last three days, ours and the source's, for sameStory().
function recentHeadlines() {
  const cutoff = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  return fs.readdirSync(CONTENT_DIR).filter((n) => n.endsWith(".md") && n.slice(0, 10) >= cutoff).flatMap((f) =>
    [...fs.readFileSync(path.join(CONTENT_DIR, f), "utf8").matchAll(/^(?:title|sourceTitle):\s*"(.*)"$/gm)].map((m) => m[1]));
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function hashTitle(title) {
  return createHash("md5").update(title).digest("hex").slice(0, 8);
}

// Parse the suggested retry delay (seconds) from a Google API 429 error message.
function parseRetryDelay(errorMessage) {
  const match = errorMessage?.match(/Please retry in (\d+(?:\.\d+)?)s/);
  return match ? parseFloat(match[1]) * 1000 : null;
}

// Returns true if the error is a per-day quota exhaustion (not a per-minute rate limit).
function isDailyQuotaExhausted(errorMessage) {
  return (
    errorMessage?.includes("GenerateRequestsPerDayPerProjectPerModel") ||
    errorMessage?.includes("GenerateContentInputTokensPerDay")
  );
}

// Retry a Gemini call up to maxRetries times, respecting the API's suggested retry delay.
// Per-minute rate limits are retried. Per-day quota exhaustion is surfaced immediately.
async function callWithRetry(modelName, prompt, maxRetries = 2) {
  const model = genAI.getGenerativeModel({ model: modelName });
  let attempt = 0;
  while (true) {
    try {
      const result = await model.generateContent(prompt);
      return result.response.text().trim();
    } catch (err) {
      const msg = err.message ?? "";
      if (!msg.includes("429")) throw err;
      if (isDailyQuotaExhausted(msg)) throw err; // no point retrying same-day
      if (attempt >= maxRetries) throw err;
      const waitMs = parseRetryDelay(msg) ?? Math.min(30000 * (attempt + 1), 90000);
      console.log(`    Rate limited (${modelName}). Waiting ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise((r) => setTimeout(r, waitMs));
      attempt++;
    }
  }
}

async function rewrite(item, countryHint, sourceName, lane) {
  const prompt = `You are a financial intelligence analyst writing for Frontier Capital Signals, a platform helping international investors discover opportunities in Ghana, Nigeria, Kenya, Malawi, and Uganda.

Based on this news item from ${sourceName}:
Title: ${item.title}
Source content: ${item.contentSnippet ?? item.title}

First decide whether it describes a business, market, policy or investment event that an investor in these markets could act on. Sport, crime, celebrity, court and party-politics stories without a clear business or policy consequence are not relevant. If it is not relevant, return exactly {"relevant": false}.${lane === "Fintech" ? " Fintech funding, licensing, regulation, partnership and product news from any African country is relevant; listicles, event promotion and holiday notices are not." : ""}

Otherwise write a concise investment intelligence brief. Rules:
- Use only facts stated in the source content above. Do not add numbers, names, dates, quotes or outcomes that are not in it
- Keep percentages exactly as the source states them. A rate or level ("a 40% duty") is not an increase ("raised by 40%"), and a move in percentage points ("from 10% to 12%") is not a percent change. If the source is unclear which it means, say so rather than choosing
- Attribute reported facts to ${sourceName} (for example "${sourceName} reports that ...")
- Write in a direct, plain, human tone like a senior analyst briefing a fund manager; state uncertainty where the source is thin
- No em dashes (use commas or periods instead)
- No filler phrases like "In conclusion", "It is worth noting", "importantly"
- 2 or 3 short paragraphs: (1) what happened, (2) why it matters to investors, (3) what to watch next
- Between 100 and 220 words. If the source content is brief, write less rather than padding it
- Return valid JSON only:
{
  "relevant": true,
  "title": "headline of at most 65 characters, investment-focused: name the company, agency or country and the key figure the way a reader would search for them; no trailing tagline such as ': What It Means for Investors'",
  "summary": "one sentence, 20-30 words, capturing the core investment signal",
  "body": "the three-paragraph analysis",
  "country": "${countryHint} or the most relevant of: Ghana, Nigeria, Kenya, Malawi, Uganda, Africa",
  "category": "one of: Infrastructure, Energy, Mining, Agriculture, Finance, Tech, Regulatory, Startup, General",
  "imageQuery": "3-4 descriptive words for an Unsplash photo that represents this topic"
}`;

  // Try primary model first, fall back to lite model if it fails with quota issues
  let text;
  try {
    text = await callWithRetry(PRIMARY_MODEL, prompt);
  } catch (primaryErr) {
    const msg = primaryErr.message ?? "";
    if (msg.includes("429")) {
      if (isDailyQuotaExhausted(msg)) {
        console.log(`  Daily quota exhausted on ${PRIMARY_MODEL}, trying ${FALLBACK_MODEL}...`);
        text = await callWithRetry(FALLBACK_MODEL, prompt);
      } else {
        throw primaryErr;
      }
    } else {
      throw primaryErr;
    }
  }

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("No JSON in response");
  return JSON.parse(jsonMatch[0]);
}

async function processItem(item, countryHint, sourceName, quotaState, lane) {
  if (!lane && !isRelevant(item)) return null;
  try {
    const data = await rewrite(item, countryHint, sourceName, lane);
    if (data.relevant === false) {
      console.log(`  Not investment-relevant (model): "${item.title}"`);
      return null;
    }
    return data;
  } catch (err) {
    const msg = err.message ?? "";
    if (msg.includes("429") && isDailyQuotaExhausted(msg)) {
      quotaState.exhausted = true;
      console.error(`  DAILY QUOTA EXHAUSTED on both models. No further generation possible today.`);
    } else {
      console.error(`  Skipped "${item.title}": ${err.message}`);
    }
    return null;
  }
}

async function fetchImageUrl(query, slug) {
  const key = process.env.UNSPLASH_ACCESS_KEY;
  if (key) {
    try {
      const url = `https://api.unsplash.com/photos/random?query=${encodeURIComponent(query + " Africa")}&orientation=landscape&client_id=${key}`;
      const res = await fetch(url, { headers: { "Accept-Version": "v1" } });
      if (res.ok) {
        const data = await res.json();
        if (data.urls?.regular) {
          console.log(`  Image: ${data.urls.regular.split("?")[0]} (Unsplash)`);
          return data.urls.regular;
        }
      }
    } catch {
      // fall through to Picsum
    }
  }
  // Deliberately no placeholder: a random picsum.photos shot bears no relation
  // to the report, and once written into frontmatter it becomes the article's
  // og:image and its Article schema image — a stock photo standing in as the
  // illustration of a financial intelligence report on every social card, chat
  // citation and search result. Returning null lets the per-article
  // opengraph-image route render the headline on the site's own card instead.
  console.log(`  Image: none (${key ? "Unsplash failed" : "no UNSPLASH_ACCESS_KEY"}); generated card will be used`);
  return null;
}

async function savePost(data) {
  const slug = `${today()}-${slugify(data.title)}-${hashTitle(data.title)}`;
  const filePath = path.join(CONTENT_DIR, `${slug}.md`);
  if (fs.existsSync(filePath)) return null;

  const imageUrl = await fetchImageUrl(data.imageQuery, slug);

  const content = `---
title: "${data.title.replace(/"/g, "'")}"
date: "${today()}"
summary: "${data.summary.replace(/"/g, "'")}"
country: "${data.country}"
category: "${data.category}"${data.topic ? `\ntopic: "${data.topic}"` : ""}
imageQuery: "${data.imageQuery}"${imageUrl ? `\nimage: "${imageUrl}"` : ""}
source: "${data.source.replace(/"/g, "'")}"
sourceUrl: "${data.sourceUrl.replace(/"/g, "%22")}"
sourceTitle: "${data.sourceTitle.replace(/["\\]/g, "'")}"${data.sourcePublished ? `\nsourcePublished: "${data.sourcePublished}"` : ""}
---

${data.body}
`;
  fs.writeFileSync(filePath, content, "utf8");
  console.log(`  Saved: ${slug}.md`);
  return slug;
}

async function run() {
  console.log(`\nFrontier Capital Signals — Daily Intelligence Generation`);
  console.log(`Date: ${today()}`);
  console.log(`Model: ${PRIMARY_MODEL} (fallback: ${FALLBACK_MODEL})\n`);

  // Skip if today already has enough posts (prevents quota waste on manual re-runs)
  const existingToday = fs.readdirSync(CONTENT_DIR).filter((f) => f.startsWith(today()));
  if (existingToday.length >= SKIP_IF_TODAY_HAS) {
    console.log(`Already have ${existingToday.length} posts for today — skipping generation.`);
    return;
  }
  if (existingToday.length > 0) {
    console.log(`Found ${existingToday.length} existing posts for today — continuing to generate more.`);
  }

  const newSlugs = [];
  // Shared state to detect when daily quota is fully exhausted across both models
  const quotaState = { exhausted: false };
  const briefedUrls = knownSourceUrls();
  console.log(`${briefedUrls.size} source URLs already briefed.`);

  // Fetch every feed before spending any quota, so a dead feed is known and
  // reported even on days the quota runs out early.
  const feedResults = [];
  const candidates = [];
  const queuedUrls = new Set();
  const recentTitles = recentHeadlines();
  for (const source of SOURCES) {
    console.log(`Fetching: ${source.url}`);
    try {
      const feed = await parser.parseURL(source.url);
      const items = feed.items ?? [];
      feedResults.push({ country: source.lane ?? source.country, name: source.name, itemCount: items.length });
      let taken = 0;
      // General-news feeds (Nile Post carries ~300 items) bury business stories,
      // so look further down, but keep at most ITEMS_PER_SOURCE per feed.
      for (const item of items.slice(0, ITEMS_SCANNED_PER_SOURCE)) {
        if (taken >= ITEMS_PER_SOURCE) break;
        const link = normalizeUrl(item.link ?? "");
        if (!link) continue;
        if (briefedUrls.has(link)) { console.log(`  Already briefed: ${link}`); continue; }
        if (!isFresh(item)) { console.log(`  Older than ${MAX_ITEM_AGE_HOURS}h: "${item.title}"`); continue; }
        if (queuedUrls.has(link)) continue; // TechCabal's two feeds overlap
        if (source.lane) {
          if (!isFintech({ title: item.title, summary: item.contentSnippet })) continue;
          const twin = [...candidates.map((c) => c.item.title), ...recentTitles].find((t) => sameStory(t, item.title));
          if (twin) { console.log(`  Same story as "${twin}": "${item.title}"`); continue; }
        } else if (!isRelevant(item)) continue;
        queuedUrls.add(link);
        candidates.push({ item, link, country: source.country, sourceName: source.name, lane: source.lane });
        taken++;
      }
    } catch (err) {
      feedResults.push({ country: source.lane ?? source.country, name: source.name, itemCount: 0, error: err.message });
      console.error(`  Failed to fetch ${source.url}: ${err.message}`);
      console.log(`::warning title=News feed failed::${source.name} (${source.country}) ${source.url}: ${err.message}`);
    }
  }

  // Briefs already written today, by country, count towards each country's cap.
  const alreadyToday = {};
  for (const f of existingToday) {
    const front = fs.readFileSync(path.join(CONTENT_DIR, f), "utf8");
    const country = /^topic:\s*"fintech"/m.test(front) ? "Fintech" : front.match(/^country:\s*"([^"]+)"/m)?.[1];
    if (country) alreadyToday[country] = (alreadyToday[country] ?? 0) + 1;
  }
  const queue = interleaveByCountry(candidates, { cap: MAX_PER_COUNTRY_PER_DAY, laneCaps: LANE_CAPS, alreadyToday });
  console.log(`\n${candidates.length} relevant candidates; ${queue.length} queued, taken country by country (cap ${MAX_PER_COUNTRY_PER_DAY} a day each).`);

  for (const { item, link, country, sourceName, lane } of queue) {
    if (quotaState.exhausted) {
      console.log(`\nStopping — daily API quota is exhausted.`);
      break;
    }
    const data = await processItem(item, country, sourceName, quotaState, lane);
    if (data) {
      data.source = sourceName;
      data.sourceUrl = link;
      data.sourceTitle = item.title ?? "";
      data.topic = lane === "Fintech" ? "fintech" : "";
      const published = Date.parse(item.isoDate ?? item.pubDate ?? "");
      data.sourcePublished = Number.isNaN(published) ? "" : new Date(published).toISOString().slice(0, 10);
      const slug = await savePost(data);
      if (slug) { newSlugs.push(slug); briefedUrls.add(link); }
    }
    // Gemini free tier: 10 RPM to stay safely under the 15 RPM limit
    await new Promise((r) => setTimeout(r, 6000));
  }

  // A covered country with no working feed fails the workflow's last step
  // (after the commit and deploy), so GitHub emails the owner instead of the
  // gap showing up months later as a lopsided feed.
  const gaps = countriesWithoutFeed(feedResults);
  if (gaps.length) {
    const msg = `No working news feed for ${gaps.join(", ")}. Failed feeds: ${feedResults.filter((r) => r.error).map((r) => `${r.name} (${r.error})`).join("; ") || "none (feeds returned no items)"}`;
    console.log(`::error title=Country without a news feed::${msg}`);
    fs.writeFileSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "fcs-feed-gap.txt"), msg + "\n");
  }

  const totalToday = existingToday.length + newSlugs.length;
  console.log(`\nGeneration complete. ${newSlugs.length} new posts (${totalToday} total for today).`);


  // Fail visibly if quota exhausted and not enough posts — prevents silent "success" with 0 content
  if (quotaState.exhausted && totalToday < MIN_NEW_POSTS) {
    console.error(
      `\nERROR: Daily Gemini API quota exhausted on both ${PRIMARY_MODEL} and ${FALLBACK_MODEL}.`
    );
    console.error(
      `Only ${totalToday} posts exist for today (need ${MIN_NEW_POSTS}).`
    );
    console.error(
      `Fix: Go to https://aistudio.google.com/ and enable billing on your Google AI project,`
    );
    console.error(
      `or wait until UTC midnight for the free tier quota to reset.`
    );
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
