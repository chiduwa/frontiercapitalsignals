// Source selection for the daily intelligence run, kept free of network and
// model calls so scripts/tests/intel-sources.test.mjs can exercise it.

export const FOCUS_COUNTRIES = ["Ghana", "Nigeria", "Kenya", "Malawi", "Uganda"];

// The run used to work through the feeds in list order, five items each, until
// the Gemini quota ran out. With Ghana's two feeds dead and no Kenyan or Ugandan
// feed at all, Malawi's two feeds wrote 45-50% of every month's briefs and
// Ghana 1-4% (July-October 2026). Candidates are now taken one country at a
// time in turn, so the quota is shared, and no country passes its daily cap.
// A candidate with a `lane` ("Fintech") queues there instead of under its
// country, so a topic can have its own allowance; laneCaps overrides `cap`.
export function interleaveByCountry(candidates, { order = [...FOCUS_COUNTRIES, "Africa"], cap = Infinity, laneCaps = {}, alreadyToday = {} } = {}) {
  const queues = new Map(order.map((c) => [c, []]));
  for (const c of candidates) {
    const lane = c.lane ?? c.country;
    if (!queues.has(lane)) queues.set(lane, []);
    queues.get(lane).push(c);
  }
  // Within a country, alternate between its feeds so one prolific feed cannot
  // fill the country's whole allowance.
  for (const [country, list] of queues) queues.set(country, alternateBySource(list));

  const taken = new Map([...queues.keys()].map((c) => [c, alreadyToday[c] ?? 0]));
  const out = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const [country, list] of queues) {
      if (!list.length || taken.get(country) >= (laneCaps[country] ?? cap)) continue;
      out.push(list.shift());
      taken.set(country, taken.get(country) + 1);
      progressed = true;
    }
  }
  return out;
}

function alternateBySource(list) {
  const bySource = new Map();
  for (const c of list) {
    const key = c.sourceName ?? "";
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(c);
  }
  const lanes = [...bySource.values()];
  const out = [];
  for (let i = 0; lanes.some((l) => i < l.length); i++) for (const l of lanes) if (i < l.length) out.push(l[i]);
  return out;
}

// Focus countries left with no working feed this run. A dead feed used to be
// one log line, which is how Ghana went without a source for months.
export function countriesWithoutFeed(feedResults, focus = FOCUS_COUNTRIES) {
  const working = new Set(feedResults.filter((r) => !r.error && r.itemCount > 0).map((r) => r.country));
  return focus.filter((c) => !working.has(c));
}

// Words that fintech headlines share without being the same story: two
// different Egyptian start-ups each "raise USD x M Series A".
const GENERIC = new Set(`
  the and for with from into over after before about its this that their they new how why what who will
  can not but all are was has have more than amid via per africa african nigeria nigerian ghana ghanaian
  kenya kenyan malawi malawian uganda ugandan egypt egyptian south fintech fintechs startup startups bank
  banks banking digital payment payments mobile money finance financial raises raise raised secures funding
  round series seed usd million billion market markets launch launches launched expands expand platform
  investors investor investment signals growth services service company firm first year month
`.split(/\s+/).filter(Boolean));

function storyTerms(title) {
  return new Set(
    String(title ?? "").toLowerCase().replace(/[\u2019']s\b/g, "").split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w)),
  );
}

// Several fintech feeds cover the same announcement on the same day, which the
// source-URL check cannot see. Two shared distinctive words mark one story.
export function sameStory(a, b) {
  const terms = storyTerms(a);
  let shared = 0;
  for (const w of storyTerms(b)) if (terms.has(w)) shared++;
  return shared >= 2;
}
