import type { MetadataRoute } from "next";
import { getAllPosts } from "@/lib/posts";
import { studies, studyUrl, RESEARCH_BASE } from "@/lib/research";

const BASE = "https://frontiercapitalsignals.com";

export default function sitemap(): MetadataRoute.Sitemap {
  const posts = getAllPosts();

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: BASE, changeFrequency: "daily", priority: 1 },
    { url: `${BASE}/intelligence`, changeFrequency: "daily", priority: 0.9 },
    { url: `${BASE}/fintech`, changeFrequency: "daily", priority: 0.9 },
    { url: `${BASE}/markets`, changeFrequency: "daily", priority: 0.7 },
    // Served by the separate `frontier-capital-signals` worker at /signals*, so it
    // never comes from getAllPosts() — list it explicitly or it stays uncrawled.
    { url: `${BASE}/signals/`, changeFrequency: "hourly", priority: 0.9 },
    { url: `${BASE}/services`, changeFrequency: "weekly", priority: 0.8 },
    { url: `${BASE}/analytics`, changeFrequency: "weekly", priority: 0.8 },
    // Productized offerings that were live but absent from the sitemap.
    { url: `${BASE}/audit`, changeFrequency: "monthly", priority: 0.7 },
    { url: `${BASE}/scan`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${BASE}/resources`, changeFrequency: "weekly", priority: 0.8 },
    { url: `${BASE}/exchanges`, changeFrequency: "weekly", priority: 0.8 },
    { url: RESEARCH_BASE, changeFrequency: "weekly", priority: 0.8 },
    { url: `${BASE}/about`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${BASE}/contact`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${BASE}/privacy`, changeFrequency: "yearly", priority: 0.3 },
  ];

  const postRoutes: MetadataRoute.Sitemap = posts.map((p) => ({
    url: `${BASE}/intelligence/${p.slug}`,
    lastModified: new Date(p.date),
    changeFrequency: "never",
    priority: 0.7,
  }));

  const researchRoutes: MetadataRoute.Sitemap = studies.map((s) => ({
    url: studyUrl(s.slug),
    lastModified: new Date(s.modified),
    changeFrequency: "monthly",
    priority: 0.8,
  }));

  return [...staticRoutes, ...researchRoutes, ...postRoutes];
}
