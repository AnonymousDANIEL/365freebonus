import { cookies } from "next/headers";
import { authorizeAdmin, apiError } from "../../_security";
import { SESSION_COOKIE, verifySession } from "../../../../lib/auth-core";
import { getAdminAuthConfig } from "../../../../lib/admin-credentials";
import { sessionIsActive } from "../../../../lib/session-store";
import { openWithdrawalEvents, withdrawalStreamOriginAllowed } from "../../../../lib/withdrawal-events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await authorizeAdmin(request);
    if (!withdrawalStreamOriginAllowed(request)) return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
    // Capture the cookie in the request context. Later callbacks run in the worker's context.
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    return openWithdrawalEvents(request, { view: "admin" }, () => {
      const config = getAdminAuthConfig();
      const session = config && verifySession(token, config);
      return Boolean(session && sessionIsActive(session));
    });
  } catch (error) { return apiError(error); }
}

export async function HEAD(request: Request) {
  try { await authorizeAdmin(request); return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return apiError(error); }
}
