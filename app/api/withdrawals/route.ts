import { getPublicWithdrawalFeed } from "../../lib/withdrawal-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  try {
    return Response.json(getPublicWithdrawalFeed(), {
      headers: { "Cache-Control": "public, max-age=0, s-maxage=15, must-revalidate" },
    });
  } catch {
    return Response.json({ error: "Withdrawal feed temporarily unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
