import type { Metadata } from "next";
import Link from "next/link";
import { getAllPosts, monthLabel, postMonths, toCardData } from "@/lib/posts";
import IntelligenceFilters from "@/components/IntelligenceFilters";

export const metadata: Metadata = {
  title: "Intelligence Feed",
  description: "Daily AI-curated investment intelligence for Ghana, Nigeria, Kenya, Malawi, and Uganda. Government projects, infrastructure tenders, energy deals, regulatory changes.",
  alternates: { canonical: "https://frontiercapitalsignals.com/intelligence" },
  keywords: ["Africa investment news", "Ghana investment opportunities 2025", "Nigeria business intelligence", "Kenya infrastructure deals", "Malawi mining", "Uganda oil investment", "Africa emerging market signals", "frontier market intelligence daily"],
  // Declaring openGraph here replaces the root layout's block entirely,
  // including its image, so the site card has to be named again.
  openGraph: { url: "https://frontiercapitalsignals.com/intelligence", type: "website", images: [{ url: "/opengraph-image", width: 1200, height: 630 }] },
};

// Briefs sent with the page. The rest load from ./briefs.json on demand.
const PAGE_SIZE = 24;

export default function IntelligencePage() {
  const posts = getAllPosts();
  const months = postMonths(posts);

  return (
    <>
      <section className="bg-sand border-b border-gray-200 py-14">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div>
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-gold/10 border border-gold/30 mb-4">
                <span className="w-1.5 h-1.5 rounded-full bg-gold animate-pulse" />
                <span className="text-gold-ink text-xs font-semibold tracking-widest uppercase">Updated Daily</span>
              </div>
              <h1 className="text-4xl font-black text-ink tracking-tight">Market Intelligence</h1>
              <p className="text-slate-500 mt-2 max-w-xl text-sm leading-relaxed">
                AI-analyzed signals from government portals, tender databases, energy registries, and on-ground sources across Ghana, Nigeria, Kenya, Malawi, and Uganda.
              </p>
            </div>
            <div className="text-sm text-slate-600 text-right shrink-0">
              <span className="text-ink font-bold text-2xl">{posts.length}</span>
              <span className="ml-1">signals published</span>
            </div>
          </div>
        </div>
      </section>

      <section className="py-12 bg-white min-h-screen">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          {posts.length === 0 ? (
            <div className="text-center py-24">
              <div className="text-5xl mb-4">📡</div>
              <h2 className="text-xl font-bold text-ink mb-2">Intelligence loading...</h2>
              <p className="text-slate-600 text-sm">Run the content generation script or check back tomorrow.</p>
            </div>
          ) : (
            <>
              {/* The cards' titles are h3; this keeps the outline h1 > h2 > h3. */}
              <h2 className="sr-only">Latest briefs</h2>
              <IntelligenceFilters
                posts={posts.slice(0, PAGE_SIZE).map(toCardData)}
                total={posts.length}
                pageSize={PAGE_SIZE}
                allUrl="/intelligence/briefs.json"
              />
            </>
          )}

          {months.length > 0 && (
            <nav aria-label="Intelligence archive by month" className="mt-14 pt-8 border-t border-gray-200">
              <h2 className="text-slate-600 text-xs font-semibold tracking-widest uppercase mb-3">Archive</h2>
              <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                {months.map(({ month, count }) => (
                  <li key={month}>
                    <Link href={`/intelligence/archive/${month}`} className="text-gold-dim font-semibold underline underline-offset-2 hover:text-gold">
                      {monthLabel(month)}
                    </Link>
                    <span className="text-slate-600"> ({count})</span>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
      </section>
    </>
  );
}
