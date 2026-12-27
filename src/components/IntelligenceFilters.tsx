"use client";
import { useEffect, useState } from "react";
import PostCard from "@/components/PostCard";
import type { PostCardData } from "@/lib/posts";

const COUNTRIES = ["All", "Ghana", "Nigeria", "Kenya", "Malawi", "Uganda"];
const CATEGORIES = ["All", "Infrastructure", "Energy", "Mining", "Agriculture", "Finance", "Tech", "Regulatory", "Startup", "General"];

// Rendering all ~2,000 cards made this page 5.6 MB of HTML and 1.5 s of
// main-thread blocking on a phone (PageSpeed 41). Filters still search every
// post; only the cards drawn are capped, and the month archive links them all.
const PAGE_SIZE = 24;

export default function IntelligenceFilters({ posts, sectors = true, pageSize = PAGE_SIZE }: {
  posts: PostCardData[];
  sectors?: boolean;
  pageSize?: number;
}) {
  const [query, setQuery] = useState("");
  const [country, setCountry] = useState("All");
  const [category, setCategory] = useState("All");
  const [shown, setShown] = useState(pageSize);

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

  const filtered = posts.filter((p) => {
    if (country !== "All" && p.country !== country) return false;
    if (category !== "All" && p.category !== category) return false;
    if (terms.length) {
      const text = `${p.title} ${p.summary} ${p.country}`.toLowerCase();
      if (!terms.every((t) => text.includes(t))) return false;
    }
    return true;
  });

  return (
    <>
      {/* Filters */}
      <div className="mb-8 space-y-4">
        <input
          type="search"
          value={query}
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
      <p className="text-slate-600 text-sm mb-6">
        Showing <span className="text-ink font-semibold">{Math.min(shown, filtered.length)}</span> of {filtered.length} reports
      </p>

      {filtered.length === 0 ? (
        <div className="text-center py-16 text-slate-600">
          No briefs match. Try a shorter search or another country.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {filtered.slice(0, shown).map((post) => <PostCard key={post.slug} post={post} />)}
          </div>
          {filtered.length > shown && (
            <div className="mt-10 text-center">
              <button
                type="button"
                onClick={() => setShown((n) => n + pageSize * 2)}
                className="px-5 py-2.5 rounded-lg border border-gray-200 text-sm font-semibold text-ink hover:border-navy transition-colors"
              >
                Show more ({filtered.length - shown} older)
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
