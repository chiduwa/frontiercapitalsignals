export default function JsonLd({ data }: { data: Record<string, unknown> }) {
  // Escape "<" so a string containing "</script>" cannot close the tag early
  // (the escaping the Next.js JSON-LD guide recommends).
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}

export const organizationSchema = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "Frontier Capital Signals",
  url: "https://frontiercapitalsignals.com",
  // /logo.png does not exist and returned 404 to validators; /apple-icon is a
  // real rendered PNG on this origin.
  logo: "https://frontiercapitalsignals.com/apple-icon",
  description:
    "AI-powered investment intelligence for Ghana, Nigeria, Kenya, Malawi, and Uganda. Daily market insights, due diligence support, and on-ground intelligence for emerging market investors.",
  sameAs: [],
  contactPoint: {
    "@type": "ContactPoint",
    contactType: "customer support",
    url: "https://frontiercapitalsignals.com/contact",
  },
  areaServed: [
    { "@type": "Country", name: "Ghana" },
    { "@type": "Country", name: "Nigeria" },
    { "@type": "Country", name: "Kenya" },
    { "@type": "Country", name: "Malawi" },
    { "@type": "Country", name: "Uganda" },
  ],
};

export const websiteSchema = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "Frontier Capital Signals",
  url: "https://frontiercapitalsignals.com",
  description: "AI-powered emerging market investment intelligence for Africa.",
  potentialAction: {
    "@type": "SearchAction",
    target: {
      "@type": "EntryPoint",
      urlTemplate: "https://frontiercapitalsignals.com/intelligence?q={search_term_string}",
    },
    "query-input": "required name=search_term_string",
  },
};

/** CollectionPage for topic listings: names what the page links to, in order. */
export function collectionSchema({ name, description, url, items }: {
  name: string; description: string; url: string; items: { name: string; url: string }[];
}) {
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name,
    description,
    url,
    isPartOf: { "@type": "WebSite", name: "Frontier Capital Signals", url: "https://frontiercapitalsignals.com" },
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: items.length,
      itemListElement: items.map((item, i) => ({ "@type": "ListItem", position: i + 1, name: item.name, url: item.url })),
    },
  };
}

export function articleSchema({
  title,
  summary,
  date,
  slug,
  country,
  category,
  image,
  sourceUrl,
}: {
  title: string;
  summary: string;
  date: string;
  slug: string;
  country: string;
  category: string;
  image?: string;
  sourceUrl?: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: title,
    description: summary,
    datePublished: date,
    dateModified: date,
    url: `https://frontiercapitalsignals.com/intelligence/${slug}`,
    // The reporting the brief is drafted from, so search and AI systems can trace it.
    ...(sourceUrl ? { isBasedOn: sourceUrl } : {}),
    // Article rich results require an image. Posts without one fall back to
    // this route's generated social card, which renders the headline.
    image: [image ?? `https://frontiercapitalsignals.com/intelligence/${slug}/opengraph-image`],
    author: {
      "@type": "Organization",
      name: "Frontier Capital Signals",
      url: "https://frontiercapitalsignals.com",
    },
    publisher: {
      "@type": "Organization",
      name: "Frontier Capital Signals",
      logo: {
        "@type": "ImageObject",
        url: "https://frontiercapitalsignals.com/apple-icon",
      },
    },
    about: [
      { "@type": "Thing", name: country },
      { "@type": "Thing", name: category },
      { "@type": "Thing", name: "African Investment" },
      { "@type": "Thing", name: "Emerging Markets" },
    ],
    keywords: `${country} investment, Africa ${category.toLowerCase()}, frontier markets, ${country} economy`,
    inLanguage: "en-US",
    isAccessibleForFree: true,
  };
}
