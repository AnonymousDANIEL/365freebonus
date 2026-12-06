import { z } from "zod";
import { listAdminWithdrawalSources, saveAdminWithdrawalSource, WithdrawalSettingsError } from "../../../lib/withdrawal-store";
import { ApiError, apiError, authorizeAdmin, jsonBody } from "../_security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const settings = z.object({
  brandId: z.string().min(1).max(128),
  url: z.string().trim().min(1).max(2048).nullable(),
  expectedUrl: z.string().max(2048).nullable(),
}).strict();

function sourceList() {
  return Response.json({ sources: listAdminWithdrawalSources() }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  try { await authorizeAdmin(request); return sourceList(); }
  catch (error) { return apiError(error); }
}

export async function PUT(request: Request) {
  try {
    await authorizeAdmin(request);
    const input = settings.safeParse(await jsonBody(request));
    if (!input.success) throw new ApiError(400, "请选择品牌并检查来源链接。");
    const { brandId, url, expectedUrl } = input.data;
    saveAdminWithdrawalSource(brandId, url, expectedUrl);
    return sourceList();
  } catch (error) {
    return apiError(error instanceof WithdrawalSettingsError ? new ApiError(error.status, error.message) : error);
  }
}
