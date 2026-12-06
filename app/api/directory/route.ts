import { publicDirectoryETag, readDirectory } from "../../lib/server-directory";
import { getAdminPath } from "../../lib/auth-core";
import { apiError } from "../admin/_security";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const body = JSON.stringify(await readDirectory(false, Date.now(), getAdminPath()));
    const etag = publicDirectoryETag(body);
    const headers = { "Cache-Control": "no-store", ETag: etag };
    const tags = request.headers.get("if-none-match")?.split(",").map(value => value.trim().replace(/^W\//, ""));
    if (tags?.includes(etag.slice(2)) || tags?.includes("*")) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
  } catch (error) { return apiError(error); }
}
