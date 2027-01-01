import { getAllPosts, toCardData } from "@/lib/posts";

// Every brief's card, built once per deploy. The feed page sends only its first
// cards and fetches this when a reader searches, filters or asks for more.
export const dynamic = "force-static";

export function GET() {
  return Response.json(getAllPosts().map(toCardData), {
    headers: {
      "Cache-Control": "public, max-age=600",
      "X-Robots-Tag": "noindex",
    },
  });
}
