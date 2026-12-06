import { readPublicBrandIdBySlug } from "../../../lib/server-directory";
import { openWithdrawalEvents, withdrawalStreamOriginAllowed } from "../../../lib/withdrawal-events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (!withdrawalStreamOriginAllowed(request)) return new Response(null, { status: 403, headers });
  const brands = new URL(request.url).searchParams.getAll("brand");
  if (brands.length === 0) return openWithdrawalEvents(request, { view: "public" });
  const [slug] = brands;
  if (brands.length !== 1 || slug.length > 100 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    return Response.json({ error: "Invalid brand" }, { status: 400, headers });
  }
  try {
    if (!readPublicBrandIdBySlug(slug)) return Response.json({ error: "Brand not found" }, { status: 404, headers });
    return openWithdrawalEvents(request, { view: "public", brandSlug: slug });
  } catch {
    return Response.json({ error: "Withdrawal updates temporarily unavailable" }, { status: 503, headers });
  }
}

// HEAD is a metadata request and must never allocate a persistent listener.
export function HEAD() { return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }); }
