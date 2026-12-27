import type { Metadata } from "next";
import Link from "next/link";
import IntelligenceFilters from "@/components/IntelligenceFilters";
import JsonLd, { collectionSchema } from "@/components/JsonLd";
import { getFintechPosts, getFintechReading, toCardData } from "@/lib/posts";

const URL = "https://frontiercapitalsignals.com/fintech";
const DESCRIPTION =
  "Mobile money, digital payments, licensing and fintech deals in Ghana, Nigeria, Kenya, Malawi, Uganda and across Africa, in short daily briefs.";

export const metadata: Metadata = {
  title: "African Fintech News",
  description: DESCRIPTION,
  alternates: { canonical: URL },
  keywords: ["African fintech news", "mobile money Africa", "Ghana fintech", "Nigeria fintech", "Kenya M-PESA", "digital payments Africa", "fintech regulation Africa"],
  openGraph: { title: "African Fintech News", description: DESCRIPTION, url: URL, type: "website", images: [{ url: "/opengraph-image", width: 1200, height: 630 }] },
};

export default function FintechPage() {
  const posts = getFintechPosts();
  const reading = getFintechReading();

  return (
    <>
      <JsonLd
        data={collectionSchema({
          name: "African Fintech News",
          description: DESCRIPTION,
          url: URL,
          // The cards the page draws first; the rest load on request.
          items: posts.slice(0, 24).map((p) => ({ name: p.title, url: `https://frontiercapitalsignals.com/intelligence/${p.slug}` })),
        })}
      />
      <section className="bg-sand border-b border-gray-200 py-12">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <h1 className="text-4xl font-black text-ink tracking-tight">African Fintech</h1>
          <p className="text-slate-600 mt-3 max-w-2xl leading-relaxed">
            Short briefs on mobile money, payments, licensing and funding, across our five markets and the rest of the continent.
          </p>
          {posts[0] && (
            <p className="text-slate-600 text-sm mt-3">
              {posts.length} briefs. Latest: <time dateTime={posts[0].date}>{posts[0].date}</time>
            </p>
          )}
        </div>
      </section>

      <section className="py-12 bg-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <h2 className="sr-only">Latest fintech briefs</h2>
          <IntelligenceFilters posts={posts.map(toCardData)} sectors={false} pageSize={12} />

          {reading.length > 0 && (
            <section aria-labelledby="reading" className="mt-16 pt-10 border-t border-gray-200 max-w-3xl">
              <h2 id="reading" className="text-xl font-black text-ink tracking-tight">Worth reading elsewhere</h2>
              <p className="text-slate-600 text-sm mt-1 mb-5">
                Recent issues of free fintech newsletters, and central bank releases. These open on the publisher&apos;s own site.
              </p>
              <ul className="divide-y divide-gray-100">
                {reading.map((r) => (
                  <li key={r.url} className="py-3">
                    <a href={r.url} target="_blank" rel="noopener noreferrer" className="text-ink text-sm font-semibold hover:text-gold-dim">
                      {r.title}
                    </a>
                    <p className="text-slate-600 text-xs mt-0.5">{r.source} &middot; <time dateTime={r.date}>{r.date}</time></p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <p className="mt-10 text-sm text-slate-600">
            Checking a rule or a licence? See the{" "}
            <Link href="/resources" className="text-gold-dim font-semibold underline underline-offset-2 hover:text-gold">regulator links for each country</Link>.
          </p>
        </div>
      </section>
    </>
  );
}
