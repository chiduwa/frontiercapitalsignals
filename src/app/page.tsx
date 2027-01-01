import MarketGlobe from "@/components/globe/MarketGlobe";
import { focusMarkets } from "@/components/globe/geometry";
import ServiceIcon from "@/components/ServiceIcon";
import Link from "next/link";
import PostCard from "@/components/PostCard";
import { getFintechPosts, getLatestPosts } from "@/lib/posts";



const services = [
  { icon: "intelligence", title: "Daily Investment Intelligence", desc: "AI-assisted summaries of public reporting, with links to the original sources." },
  { icon: "due-diligence", title: "Due Diligence Support", desc: "On-ground verification, risk assessments, and local intelligence that remote analysts cannot access." },
  { icon: "deal-origination", title: "Deal Origination", desc: "Access off-market opportunities through our established networks across five high-growth African economies." },
  { icon: "market-entry", title: "Market Entry Strategy", desc: "Country-specific roadmaps covering regulatory requirements, tax structures, local partner matching, and land access." },
  { icon: "field-research", title: "Market Surveys & Field Research", desc: "Primary research with real respondents in-market. Consumer sentiment, sector mapping, competitive intelligence." },
  { icon: "optimization", title: "Process Optimization", desc: "Operational consulting to help businesses in African markets reduce costs and delays." },
];

const sectors = [
  { icon: "infrastructure", name: "Infrastructure & PPP", href: "/intelligence?sector=Infrastructure", countries: "GH · NG · KE · UG" },
  { icon: "energy", name: "Energy & Renewables", href: "/intelligence?sector=Energy", countries: "GH · KE · MWI" },
  { icon: "finance", name: "Fintech & Digital Finance", href: "/fintech", countries: "NG · KE · GH" },
  { icon: "agriculture", name: "Agribusiness & Export", href: "/intelligence?sector=Agriculture", countries: "GH · UG · MWI" },
  { icon: "mining", name: "Mining & Extractives", href: "/intelligence?sector=Mining", countries: "GH · MWI · UG" },
  { icon: "property", name: "Real Estate", href: "/intelligence?q=real%20estate", countries: "NG · KE · GH" },
];

export default function HomePage() {
  const posts = getLatestPosts(3);
  const shown = new Set(posts.map((p) => p.slug));
  const fintech = getFintechPosts().filter((p) => !shown.has(p.slug)).slice(0, 3);

  return (
    <>
      {/* Hero — dark, dramatic */}
      <section className="relative overflow-hidden bg-navy min-h-[88vh] flex items-center">
        {/* Subtle grid pattern */}
        <div
          className="absolute inset-0 opacity-[0.04]"
          style={{ backgroundImage: "linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)", backgroundSize: "64px 64px" }}
        />
        {/* Gold glow */}
        <div className="absolute top-1/4 right-1/4 w-96 h-96 bg-gold/10 rounded-full blur-3xl pointer-events-none" />

        <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16 lg:py-20 w-full grid grid-cols-1 lg:grid-cols-[1.05fr_1fr] gap-6 lg:gap-4 items-center">
          <div className="max-w-3xl">
            {/* Live badge */}
            <div className="inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-full bg-white/10 border border-white/20 mb-8">
              <span className="w-2 h-2 rounded-full bg-gold animate-pulse" />
              <span className="text-white/80 text-xs font-semibold tracking-widest uppercase">Live Market Intelligence</span>
            </div>

            <h1 className="text-5xl sm:text-6xl xl:text-7xl font-black text-white leading-[1.05] mb-6 tracking-tight">
              African Markets.<br />
              <span className="text-gradient-gold">Clearer Context.</span>
            </h1>

            <p className="text-white/70 text-lg sm:text-xl leading-relaxed mb-10 max-w-xl">
              Daily news summaries and research support for Ghana, Nigeria, Kenya, Malawi, and Uganda. Follow the sources, understand the context, and decide what to investigate next.
            </p>

            <div className="flex flex-col sm:flex-row gap-4">
              <Link
                href="/intelligence"
                className="inline-flex items-center justify-center gap-2 px-7 py-3.5 rounded-lg gradient-gold text-white font-bold text-sm hover:opacity-90 transition-opacity shadow-lg shadow-gold/20"
              >
                Read Today&apos;s Intelligence
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </Link>
              <Link
                href="/services"
                className="inline-flex items-center justify-center gap-2 px-7 py-3.5 rounded-lg border border-white/20 text-white/80 font-semibold text-sm hover:bg-white/10 transition-colors"
              >
                Explore Services
              </Link>
            </div>
          </div>
          <MarketGlobe />
        </div>
      </section>

      <nav className="bg-sand border-b border-gray-200" aria-label="Explore our focus markets">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 flex flex-wrap items-center gap-x-8 gap-y-4">
          <p className="text-slate-600 text-xs uppercase tracking-widest font-semibold">Five focus markets</p>
          {focusMarkets.map(({ name: market }) => (
            <Link key={market} href={`/resources#${market.toLowerCase()}`} className="text-ink font-semibold underline underline-offset-4 decoration-gold/50 hover:decoration-gold">
              {market}
            </Link>
          ))}
        </div>
      </nav>

      {/* Latest Intelligence — white */}
      {posts.length > 0 && (
        <section className="py-16 bg-white">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="flex items-end justify-between mb-8">
              <div>
                <h2 className="text-3xl font-black text-ink tracking-tight">Latest briefs</h2>
              </div>
              <Link href="/intelligence" className="text-gold-dim text-sm font-semibold hover:text-gold-ink hidden sm:flex items-center gap-1 transition-colors">
                View all
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </Link>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {posts.map((post) => <PostCard key={post.slug} post={post} />)}
            </div>
            {fintech.length > 0 && (
              <div className="mt-12 pt-8 border-t border-gray-200">
                <div className="flex items-baseline justify-between gap-4 mb-2">
                  <h2 className="text-xl font-black text-ink tracking-tight">Fintech</h2>
                  <Link href="/fintech" className="text-gold-dim text-sm font-semibold hover:text-gold-ink transition-colors">All fintech briefs</Link>
                </div>
                <ul className="grid grid-cols-1 md:grid-cols-3 md:gap-6 divide-y md:divide-y-0 divide-gray-100">
                  {fintech.map((p) => (
                    <li key={p.slug}>
                      <Link href={`/intelligence/${p.slug}`} className="group block py-3">
                        <span className="block text-ink text-sm font-semibold leading-snug group-hover:text-gold-dim transition-colors">{p.title}</span>
                        <span className="block text-slate-600 text-xs mt-1">{p.country} &middot; {p.date}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Services — white */}
      <section className="py-24 bg-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl mb-14">
            <p className="text-gold-dim text-xs font-semibold tracking-widest uppercase mb-3">What We Do</p>
            <h2 className="text-4xl font-black text-ink mb-4 tracking-tight">Intelligence You Can Act On</h2>
            <p className="text-slate-500 text-lg leading-relaxed">
              From daily AI-curated signals to full-scale market entry support, we provide the intelligence layer that turns African markets from opaque to legible. And for businesses that need their own numbers in order, we build the data and analytics behind that too.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {services.map(({ icon, title, desc }) => (
              <div key={title} data-fx-tilt className="bg-white border border-gray-200 rounded-xl p-6 hover:border-gold/50 hover:shadow-md transition-all group">
                <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-xl border border-gold/20 bg-gold/5 text-gold-dim"><ServiceIcon name={icon} /></div>
                <h3 className="text-ink font-bold mb-2 group-hover:text-gold-dim transition-colors">{title}</h3>
                <p className="text-slate-600 text-sm leading-relaxed">{desc}</p>
              </div>
            ))}
            {/* Featured, full-width: the analytics offering is a different buyer
                from the investor services above, so it gets its own row. */}
            <Link
              href="/analytics"
              className="sm:col-span-2 lg:col-span-3 bg-sand border border-gold/30 rounded-xl p-6 sm:p-8 hover:border-gold hover:shadow-md transition-all group flex flex-col sm:flex-row sm:items-center gap-6"
            >
              <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border border-gold/20 bg-white text-gold-dim">
                <ServiceIcon name="analytics" className="h-8 w-8" />
              </div>
              <div className="flex-1">
                <div className="flex items-center gap-3 mb-1.5">
                  <h3 className="text-ink font-bold group-hover:text-gold-dim transition-colors">Data &amp; Business Analytics</h3>
                  <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full gradient-gold text-white">Also Available</span>
                </div>
                <p className="text-slate-600 text-sm leading-relaxed">
                  Dashboards, data pipelines, forecasting models, and marketing analytics. The market data, research pipeline and signal engine on this site were built in-house, and we build the same kind of thing for clients.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 text-gold-dim font-semibold text-sm shrink-0">
                See what we build
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </span>
            </Link>
          </div>
          <div className="mt-10">
            <Link href="/services" className="inline-flex items-center gap-2 text-gold-dim font-semibold hover:text-gold-light transition-colors text-sm">
              View all services
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
            </Link>
          </div>
        </div>
      </section>

      {/* Signals teaser — navy, links out to the separate Cloudflare Worker at /signals */}
      <section className="py-24 bg-navy relative overflow-hidden">
        <div className="absolute top-0 right-0 w-[500px] h-[300px] bg-gold/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
            <div>
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/10 border border-white/20 mb-5">
                <span className="w-1.5 h-1.5 rounded-full bg-gold animate-pulse" />
                <span className="text-white/80 text-xs font-semibold tracking-widest uppercase">New · Quantitative Tool</span>
              </div>
              <h2 className="text-4xl font-black text-white mb-5 tracking-tight">Frontier Capital Signals</h2>
              <p className="text-white/70 text-lg leading-relaxed mb-4 max-w-xl">
                Hourly confluence screens across 290 US equities and 150+ cryptocurrencies. Each asset is scored by up to 32 candidate techniques, from RSI and MACD to Wall Street price targets, reversal detection and multi-year seasonal analogs, and only techniques whose own record beats a no-skill baseline carry live weight. A setup that cannot clear its own historical no-skill baseline is withheld rather than published.
              </p>
              <p className="text-white/70 text-sm mb-8 max-w-xl">
                Mechanical technical analysis, not investment advice. Markets carry real risk of loss.
              </p>
              <a
                href="/signals"
                className="inline-flex items-center justify-center gap-2 px-7 py-3.5 rounded-lg gradient-gold text-white font-bold text-sm hover:opacity-90 transition-opacity shadow-lg shadow-gold/20"
              >
                View Live Signals
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </a>
            </div>
            <div className="tilt-stage grid grid-cols-2 gap-3">
              {[
                { label: "Assets Screened", value: "440+" },
                { label: "Candidate Techniques", value: "32" },
                { label: "Refresh Rate", value: "Hourly" },
                { label: "Coverage", value: "Crypto + US Equities" },
              ].map(({ label, value }) => (
                <div key={label} data-fx-glass className="tilt-card bg-white/5 border border-white/10 rounded-xl p-5">
                  <p className="text-2xl font-black text-gradient-gold">{value}</p>
                  <p className="text-white/60 text-xs font-semibold mt-1">{label}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Opportunity scores — sand */}
      <section className="py-24 bg-sand">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-16 items-center">
            <div>
              <p className="text-gold-dim text-xs font-semibold tracking-widest uppercase mb-3">Market Coverage</p>
              <h2 className="text-4xl font-black text-ink mb-5 tracking-tight">Sectors Worth Following</h2>
              <p className="text-slate-600 leading-relaxed mb-8">
                Infrastructure, energy, finance, and the businesses around them. Use our reporting as a starting point for research, then check the underlying sources and local conditions.
              </p>
              <Link href="/intelligence" className="inline-flex items-center gap-2 px-6 py-3 rounded-lg bg-navy text-white font-semibold text-sm hover:bg-navy-700 transition-colors">
                See Full Intelligence Feed
              </Link>
            </div>
            <div className="tilt-stage space-y-3">
              {sectors.map(({ icon, name, href, countries }) => (
                <Link key={name} href={href} className="tilt-card block bg-white border border-gray-200 rounded-xl p-4 hover:border-gold/60 transition-colors">
                  <div className="flex items-center gap-4">
                    <span className="text-gold-dim shrink-0"><ServiceIcon name={icon} className="h-6 w-6" /></span>
                    <div>
                      <span className="text-ink font-semibold text-sm">{name}</span>
                      <span className="ml-2 text-slate-600 text-xs">{countries}</span>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* CTA — dark */}
      <section className="py-24 bg-navy relative overflow-hidden">
        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[600px] h-[300px] bg-gold/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center">
          <p className="text-gold text-xs font-semibold tracking-widest uppercase mb-4">Why Now</p>
          <h2 className="text-4xl sm:text-5xl font-black text-white mb-6 max-w-3xl mx-auto leading-tight tracking-tight">
            Understand Your Next Market
          </h2>
          <p className="text-white/60 text-lg max-w-xl mx-auto mb-10">
            Tell us which market you are exploring and what you need to understand. We can discuss the research and local support your project needs.
          </p>
          <div className="flex flex-col sm:flex-row gap-4 justify-center">
            <Link href="/contact" className="px-8 py-3.5 rounded-lg gradient-gold text-white font-bold hover:opacity-90 transition-opacity shadow-lg shadow-gold/20">
              Request a Market Briefing
            </Link>
            <Link href="/resources" className="px-8 py-3.5 rounded-lg border border-white/20 text-white/80 font-semibold hover:bg-white/10 transition-colors">
              Investor Resources
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
