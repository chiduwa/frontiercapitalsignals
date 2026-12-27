// Free newsletters and official releases listed on /fintech.
//
// These are read through the public feeds their authors publish, so no mailbox
// or sign-up is involved. Only the headline, date and link are kept: a
// newsletter is its author's own analysis, so the site points readers to it
// and never feeds it to the model for rewriting.
export const READING_SOURCES = [
  { name: "Fintech Brainfood", kind: "Newsletter", host: "fintechbrainfood.com", url: "https://www.fintechbrainfood.com/feed" },
  { name: "Fintech Business Weekly", kind: "Newsletter", host: "fintechbusinessweekly.substack.com", url: "https://fintechbusinessweekly.substack.com/feed" },
  {
    name: "Central Bank of Kenya", kind: "Official", host: "centralbank.go.ke", url: "https://www.centralbank.go.ke/feed/",
    // Its feed also carries farm surveys, tree planting and staff events.
    match: /\b(MPC|CBR|payments?|digital|mobile money|licen[cs]\w*|financial sector|fintech)\b/i,
  },
];

export const PER_SOURCE = 2;
// A newsletter that stops publishing drops off the page by itself.
export const MAX_AGE_DAYS = 45;

const PROFANITY = /\b(?:\w*shit\w*|\w*fuck\w*|bitch\w*|asshole\w*)\b/i;

export function cleanHeadline(raw) {
  return String(raw ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function ownLink(link, host) {
  try {
    const u = new URL(link);
    return u.protocol === "https:" && (u.hostname === host || u.hostname.endsWith(`.${host}`)) ? u.toString() : null;
  } catch {
    return null;
  }
}

export function pickReading(source, items, { now = Date.now(), perSource = PER_SOURCE } = {}) {
  const out = [];
  for (const item of items) {
    const title = cleanHeadline(item.title);
    const url = ownLink(item.link, source.host);
    const published = Date.parse(item.isoDate ?? item.pubDate ?? "");
    if (!title || title.length > 160 || PROFANITY.test(title) || !url) continue;
    if (Number.isNaN(published) || now - published > MAX_AGE_DAYS * 86400000) continue;
    if (source.match && !source.match.test(title)) continue;
    out.push({ source: source.name, kind: source.kind, title, url, date: new Date(published).toISOString().slice(0, 10) });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, perSource);
}
