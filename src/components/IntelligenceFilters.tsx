"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import PostCard from "@/components/PostCard";
import type { PostCardData } from "@/lib/posts";

const COUNTRIES = ["All", "Ghana", "Nigeria", "Kenya", "Malawi", "Uganda"];
const CATEGORIES = ["All", "Infrastructure", "Energy", "Mining", "Agriculture", "Finance", "Tech", "Regulatory", "Startup", "General"];

// Rendering all ~2,000 cards made this page 5.6 MB of HTML and 1.5 s of
// main-thread blocking on a phone (PageSpeed 41), so only this many are drawn.
// Sending every card's text still made it 2 MB, so with `allUrl` the page gets
// the first cards only and fetches the rest on a search, a filter or "Show
// more". Filters still cover every post, and the month archive links them all.
const PAGE_SIZE = 24;

export default function IntelligenceFilters({ posts: initial, total = initial.length, allUrl, sectors = true, pageSize = PAGE_SIZE }: {
  posts: PostCardData[];
  total?: number;
  allUrl?: string;
  sectors?: boolean;
  pageSize?: number;
}) {
  const [query, setQuery] = useState("");
  const [country, setCountry] = useState("All");
  const [category, setCategory] = useState("All");
  const [shown, setShown] = useState(pageSize);
  const [all, setAll] = useState<PostCardData[] | null>(allUrl ? null : initial);
  const [failed, setFailed] = useState(false);
  const loading = useRef(false);

  const loadAll = useCallback(async () => {
    if (!allUrl || loading.current) return;
    loading.current = true;
    try {
      const res = await fetch(allUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list: PostCardData[] = await res.json();
      // A cached copy can predate the page, so keep any newer brief it lacks.
      const slugs = new Set(list.map((p) => p.slug));
      setAll([...initial.filter((p) => !slugs.has(p.slug)), ...list]);
      setFailed(false);
    } catch {
      loading.current = false; // lets "Try again" start a new request
      setFailed(true);
    }
  }, [allUrl, initial]);

  // Links such as /intelligence?sector=Energy, and the ?q= search the site
  // advertises in its structured data. Read after mount so the page stays static.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const pick = (name: string, allowed: string[]) => allowed.find((v) => v.toLowerCase() === params.get(name)?.toLowerCase());
    /* eslint-disable react-hooks/set-state-in-effect */
    setCountry(pick("country", COUNTRIES) ?? "All");
    setCategory(pick("sector", CATEGORIES) ?? "All");
    setQuery(params.get("q")?.slice(0, 100) ?? "");
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

  const filtering = terms.length > 0 || country !== "All" || category !== "All";
  const needsAll = !all && (filtering || shown > initial.length);
  useEffect(() => {
    // The state it sets arrives with the response, not during this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (needsAll) void loadAll();
  }, [needsAll, loadAll]);

  const filtered = (all ?? initial).filter((p) => {
    if (country !== "All" && p.country !== country) return false;
    if (category !== "All" && p.category !== category) return false;
    if (terms.length) {
      const text = `${p.title} ${p.summary} ${p.country}`.toLowerCase();
      if (!terms.every((t) => text.includes(t))) return false;
    }
    return true;
  });
  const retry = () => { setFailed(false); void loadAll(); };

  // Until the full list arrives, only the unfiltered count is known.
  const count = all || filtering ? filtered.length : total;

  return (
    <>
      {/* Filters */}
      <div className="mb-8 space-y-4">
        <input
          type="search"
          value={query}
          onFocus={() => { if (!all) void loadAll(); }}
          onChange={(e) => { setQuery(e.target.value); setShown(pageSize); }}
          aria-label="Search briefs"
          placeholder="Search briefs"
          className="w-full max-w-md rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm text-ink placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-gold-dim"
        />
        <div>
          <p className="text-slate-600 text-xs font-semibold tracking-widest uppercase mb-2">Country</p>
          <div className="flex flex-wrap gap-2">
            {COUNTRIES.map((c) => (
              <button
                key={c}
                onClick={() => { setCountry(c); setShown(pageSize); }}
                aria-pressed={country === c}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  country === c
                    ? "bg-navy text-white"
                    : "bg-white border border-gray-200 text-slate-600 hover:border-navy hover:text-navy"
                }`}
              >
                {c}
              </button>
            ))}
          </div>
        </div>
        {sectors && <div>
          <p className="text-slate-600 text-xs font-semibold tracking-widest uppercase mb-2">Sector</p>
          <div className="flex flex-wrap gap-2">
            {CATEGORIES.map((c) => (
              <button
                key={c}
                onClick={() => { setCategory(c); setShown(pageSize); }}
                aria-pressed={category === c}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  category === c
                    ? "gradient-gold text-white"
                    : "bg-white border border-gray-200 text-slate-600 hover:border-gold hover:text-gold-dim"
                }`}
              >
                {c}
              </button>
            ))}
          </div>
        </div>}
      </div>

      {/* Count */}
      <p role="status" className="text-slate-600 text-sm mb-6">
        {needsAll && failed ? (
          <>
            Older briefs did not load.{" "}
            <button type="button" onClick={retry} className="text-gold-dim font-semibold underline underline-offset-2 hover:text-gold">
              Try again
            </button>
          </>
        ) : needsAll ? (
          <>Loading all {total} briefs…</>
        ) : (
          <>Showing <span className="text-ink font-semibold">{Math.min(shown, count)}</span> of {count} reports</>
        )}
      </p>

      {filtered.length === 0 ? !needsAll && (
        <div className="text-center py-16 text-slate-600">
          No briefs match. Try a shorter search or another country.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {filtered.slice(0, shown).map((post) => <PostCard key={post.slug} post={post} />)}
          </div>
          {count > Math.min(shown, filtered.length) && (
            <div className="mt-10 text-center">
              <button
                type="button"
                onClick={needsAll ? retry : () => setShown((n) => n + pageSize * 2)}
                className="px-5 py-2.5 rounded-lg border border-gray-200 text-sm font-semibold text-ink hover:border-navy transition-colors"
              >
                {!needsAll ? `Show more (${count - shown} older)` : failed ? "Older briefs did not load. Try again" : "Loading older briefs…"}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
