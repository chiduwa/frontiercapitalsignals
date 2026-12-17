import fs from "fs";
import path from "path";
import matter from "gray-matter";
import { remark } from "remark";
import remarkHtml from "remark-html";

const CONTENT_DIR = path.join(process.cwd(), "content/intelligence");

export interface Post {
  slug: string;
  title: string;
  date: string;
  summary: string;
  country: string;
  category: string;
  imageQuery: string;
  image?: string;   // real stored image; placeholder URLs are stripped by realImage()
  // The reporting the brief was drafted from (posts generated before 2026-10-09 have none).
  source?: string;
  sourceUrl?: string;
  sourcePublished?: string;
  // Optional <title> override, set by hand on a brief whose generated headline
  // is clipped by seoTitle() or misses the wording people search for. The
  // headline itself (H1, og:title, cards) is unchanged.
  seoTitle?: string;
  content?: string;
}

// What a listing card shows. The /intelligence page hands every post to a
// client component for filtering, so it sends only these fields.
export type PostCardData = Pick<Post, "slug" | "title" | "date" | "summary" | "country" | "category" | "image">;

export function toCardData({ slug, title, date, summary, country, category, image }: Post): PostCardData {
  return image ? { slug, title, date, summary, country, category, image } : { slug, title, date, summary, country, category };
}

// "2026-10" -> "October 2026"
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

// Months that have posts, newest first, with their counts.
export function postMonths(posts: Pick<Post, "date">[] = getAllPosts()): { month: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const p of posts) {
    const month = p.date.slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([month, count]) => ({ month, count }));
}

function ensureDir() {
  try {
    if (!fs.existsSync(CONTENT_DIR)) fs.mkdirSync(CONTENT_DIR, { recursive: true });
  } catch {
    // Read-only runtimes (e.g. Cloudflare Workers) can't mkdir — the content
    // directory is already populated from the repo at build time, so this is
    // only a convenience for fresh local checkouts and safe to skip elsewhere.
  }
}

export function getAllPosts(): Post[] {
  ensureDir();
  const files = fs.readdirSync(CONTENT_DIR).filter((f) => f.endsWith(".md"));
  const posts = files.map((filename) => {
    const slug = filename.replace(/\.md$/, "");
    const raw = fs.readFileSync(path.join(CONTENT_DIR, filename), "utf8");
    const { data } = matter(raw);
    return {
      slug,
      title: data.title || "Untitled",
      date: data.date || "",
      summary: data.summary || "",
      country: data.country || "Africa",
      category: data.category || "General",
      imageQuery: data.imageQuery || "Africa business",
      image: realImage(data.image),
    } as Post;
  });
  return posts.sort((a, b) => (a.date < b.date ? 1 : -1));
}

// 378 of the existing posts have `image: "https://picsum.photos/seed/<slug>/..."`
// baked into their frontmatter, written by the generator whenever the Unsplash
// lookup was unavailable. A random stock photo is not an illustration of a
// financial intelligence report, and a stored one is worse than none: it feeds
// og:image and the Article schema image, so it is what shows on every social
// card, chat citation and rich result. Treating it as absent lets the
// per-article opengraph-image route render the headline instead.
function realImage(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return /(^|\/\/)([a-z0-9-]+\.)*picsum\.photos\//i.test(value) ? undefined : value;
}

export async function getPostBySlug(slug: string): Promise<Post | null> {
  ensureDir();
  const filePath = path.join(CONTENT_DIR, `${slug}.md`);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const { data, content } = matter(raw);
  const processed = await remark().use(remarkHtml).process(content);
  return {
    slug,
    title: data.title || "Untitled",
    date: data.date || "",
    summary: data.summary || "",
    country: data.country || "Africa",
    category: data.category || "General",
    imageQuery: data.imageQuery || "Africa business",
    image: realImage(data.image),
    source: typeof data.source === "string" && data.source.trim() ? data.source.trim() : undefined,
    sourceUrl: typeof data.sourceUrl === "string" && /^https?:\/\//.test(data.sourceUrl) ? data.sourceUrl : undefined,
    sourcePublished: typeof data.sourcePublished === "string" && data.sourcePublished ? data.sourcePublished : undefined,
    seoTitle: typeof data.seoTitle === "string" && data.seoTitle.trim() ? data.seoTitle.trim() : undefined,
    content: processed.toString(),
  };
}

export function getLatestPosts(n = 6): Post[] {
  return getAllPosts().slice(0, n);
}
