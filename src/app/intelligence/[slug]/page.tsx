import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { getPostBySlug, getAllPosts, getRelatedPosts } from "@/lib/posts";
import { isFintech } from "../../../../scripts/lib/fintech.mjs";
import JsonLd, { articleSchema } from "@/components/JsonLd";
import { seoTitle, seoDescription } from "@/lib/seo";

export async function generateStaticParams() {
  return getAllPosts().map((p) => ({ slug: p.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPostBySlug(slug);
  if (!post) return {};
  const canonical = `https://frontiercapitalsignals.com/intelligence/${slug}`;
  // When the post carries a real image, use it. Otherwise omit `images`
  // entirely so Next falls back to this route's opengraph-image.tsx, which
  // renders the headline on the site's own card — the previous fallback was a
  // random picsum.photos stock photo with no relation to the story.
  const ogImages = post.image ? [{ url: post.image, width: 1200, height: 630 }] : undefined;
  return {
    // `absolute` opts out of the root layout's "%s | Frontier Capital Signals"
    // template: at 27 characters it pushed these headlines past what Google
    // renders. seoTitle adds the brand back whenever it fits. og:title below
    // keeps the untruncated headline, since social cards have a wider budget.
    title: { absolute: seoTitle(post.seoTitle ?? post.title) },
    description: seoDescription(post.summary),
    keywords: [
      post.country,
      post.category,
      `${post.country} investment`,
      `Africa ${post.category.toLowerCase()}`,
      "frontier markets",
      "Africa investment intelligence",
      "emerging markets Africa",
    ],
    alternates: { canonical },
    openGraph: {
      title: post.title,
      description: post.summary,
      type: "article",
      publishedTime: post.date,
      url: canonical,
      ...(ogImages ? { images: ogImages } : {}),
      siteName: "Frontier Capital Signals",
    },
    twitter: {
      card: "summary_large_image",
      title: post.title,
      description: post.summary,
      ...(ogImages ? { images: ogImages.map((i) => i.url) } : {}),
    },
  };
}

const countryFlag: Record<string, string> = {
  Ghana: "🇬🇭", Nigeria: "🇳🇬", Kenya: "🇰🇪", Malawi: "🇲🇼", Uganda: "🇺🇬", Africa: "🌍",
};

const categoryColor: Record<string, string> = {
  Energy: "bg-amber-100 text-amber-700",
  Infrastructure: "bg-blue-100 text-blue-700",
  Mining: "bg-orange-100 text-orange-700",
  Agriculture: "bg-green-100 text-green-700",
  Tech: "bg-purple-100 text-purple-700",
  Finance: "bg-emerald-100 text-emerald-700",
  Regulatory: "bg-red-100 text-red-700",
  Startup: "bg-pink-100 text-pink-700",
  General: "bg-gray-100 text-gray-600",
};

export default async function PostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = await getPostBySlug(slug);
  if (!post) notFound();

  // Same reasoning as the og:image: the site's own generated card, which
  // renders this headline, beats a random stock photo as the hero.
  const imageUrl = post.image ?? `/intelligence/${slug}/opengraph-image`;
  const related = getRelatedPosts(post);
  const feed = isFintech(post) ? { href: "/fintech", label: "All fintech briefs" } : { href: "/intelligence", label: "All briefs" };
  const catStyle = categoryColor[post.category] ?? categoryColor.General;

  return (
    <article className="bg-white min-h-screen">
      <JsonLd data={articleSchema({ title: post.title, summary: post.summary, date: post.date, slug, country: post.country, category: post.category, image: post.image, sourceUrl: post.sourceUrl })} />
      {/* Hero image */}
      <div className="relative h-64 sm:h-80 w-full overflow-hidden bg-gray-100">
        <Image src={imageUrl} alt={post.title} fill className="object-cover" unoptimized priority />
        <div className="absolute inset-0 bg-gradient-to-t from-black/50 to-transparent" />
      </div>

      {/* Content */}
      <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        {/* Meta */}
        <div className="flex flex-wrap items-center gap-3 mb-5">
          <span className="text-2xl">{countryFlag[post.country] ?? "🌍"}</span>
          <span className="text-gold-dim font-semibold text-sm">{post.country}</span>
          <span className="text-gray-300">·</span>
          <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${catStyle}`}>{post.category}</span>
          <span className="text-gray-300">·</span>
          <time className="text-slate-600 text-sm">{post.date}</time>
        </div>

        <h1 className="text-3xl sm:text-4xl font-black text-ink leading-tight mb-6 tracking-tight">{post.title}</h1>

        {/* Summary callout */}
        <div className="bg-amber-50 border-l-4 border-gold rounded-r-xl px-6 py-4 mb-10">
          <p className="text-gold-dim text-xs font-semibold tracking-widest uppercase mb-2">Intelligence Summary</p>
          <p className="text-slate-700 leading-relaxed text-sm">{post.summary}</p>
        </div>

        {/* Body */}
        <div className="prose-investment" dangerouslySetInnerHTML={{ __html: post.content ?? "" }} />

        {/* Source */}
        {post.sourceUrl && (
          <p className="mt-10 text-sm text-slate-600">
            Based on reporting by{" "}
            <a href={post.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-gold-dim font-semibold underline hover:text-gold transition-colors">
              {post.source ?? new URL(post.sourceUrl).hostname}
            </a>
            {post.sourcePublished ? <>, published {post.sourcePublished}</> : null}.
          </p>
        )}

        {related.length > 0 && (
          <nav aria-labelledby="keep-reading" className="mt-12 pt-8 border-t border-gray-200">
            <div className="flex items-baseline justify-between gap-4 mb-2">
              <h2 id="keep-reading" className="text-lg font-black text-ink tracking-tight">Keep reading</h2>
              <Link href={feed.href} className="text-gold-dim text-sm font-semibold hover:text-gold transition-colors">{feed.label}</Link>
            </div>
            <ul className="divide-y divide-gray-100">
              {related.map((p) => (
                <li key={p.slug}>
                  <Link href={`/intelligence/${p.slug}`} className="group block py-4">
                    <span className="block text-ink font-semibold leading-snug group-hover:text-gold-dim transition-colors">{p.title}</span>
                    <span className="block text-slate-600 text-xs mt-1">{p.country} &middot; {p.date}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}

        {/* Disclaimer */}
        <div className="mt-10 pt-8 border-t border-gray-100">
          <p className="text-slate-600 text-xs leading-relaxed">
            This brief was drafted with AI assistance from public news reporting. It is provided for informational purposes only and does not constitute investment advice. Frontier Capital Signals makes no representations as to the accuracy, completeness, or timeliness of this information. Always conduct independent due diligence before making investment decisions.
          </p>
        </div>
      </div>
    </article>
  );
}
