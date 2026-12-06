import { getPublicBrandWithdrawalFeed, getPublicWithdrawalFeed } from "../../lib/withdrawal-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

export function GET(request: Request) {
  try {
    const brands = new URL(request.url).searchParams.getAll("brand");
    if (brands.length) {
      const [slug] = brands;
      if (brands.length !== 1 || slug.length > 100 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        return Response.json({ error: "Invalid brand" }, { status: 400, headers: noStore });
      }
      const feed = getPublicBrandWithdrawalFeed(slug);
      return feed ? Response.json(feed, { headers: noStore })
        : Response.json({ error: "Brand not found" }, { status: 404, headers: noStore });
    }
    // A change notice is emitted after commit. Always read its fresh snapshot, even behind a CDN.
    return Response.json(getPublicWithdrawalFeed(), { headers: noStore });
  } catch {
    return Response.json({ error: "Withdrawal feed temporarily unavailable" }, {
      status: 503, headers: noStore,
    });
  }
}
