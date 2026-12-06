"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, RefreshCw } from "lucide-react";
import type { AdminWithdrawalSource } from "../lib/withdrawal-types";
import "./withdrawal-sources-admin.css";

type AdminRequest = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Result = { sources: AdminWithdrawalSource[] };
type Feedback = { message: string; error?: boolean; expired?: boolean };
type Draft = { brandId: string; value: string; expectedUrl: string | null };
const api = "/api/admin/withdrawal-sources";
const labels = {
  pending: "等待自动检查", checking: "检查中", ok: "已识别提款记录", empty: "来源暂无提款记录",
  unsupported: "未识别到提款列表", restricted: "来源限制服务器所在地区访问", failed: "读取失败，将自动重试",
} satisfies Record<AdminWithdrawalSource["status"], string>;
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Kuala_Lumpur", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function requestFailure(error: unknown): Feedback {
  return {
    message: error instanceof Error ? error.message : "无法连接服务器，请稍后重试。",
    error: true, expired: error instanceof Error && "status" in error && error.status === 401,
  };
}

export default function WithdrawalSourcesSettings({ request, signInPath }: { request: AdminRequest; signInPath: string }) {
  const [sources, setSources] = useState<AdminWithdrawalSource[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [readError, setReadError] = useState<Feedback | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const generation = useRef(0);
  const savingRef = useRef(false);
  const source = sources?.find(row => row.brandId === selectedId) ?? sources?.[0];
  const edit = draft?.brandId === source?.brandId ? draft : null;
  const url = edit?.value ?? source?.customUrl ?? "";
  const conflict = Boolean(edit && edit.expectedUrl !== source?.customUrl);
  const notice = readError ?? feedback;

  const refresh = useCallback(async () => {
    if (savingRef.current) return;
    const current = ++generation.current;
    setRefreshing(true);
    try {
      const data = await request<Result>(api);
      if (generation.current === current) { setSources(data.sources); setReadError(null); }
    } catch (error) {
      if (generation.current === current) setReadError(requestFailure(error));
    } finally {
      if (generation.current === current) setRefreshing(false);
    }
  }, [request]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 30_000);
    return () => { window.clearInterval(timer); generation.current++; };
  }, [refresh]);

  async function save(nextUrl: string | null) {
    if (!source || savingRef.current || conflict) return;
    const current = ++generation.current;
    savingRef.current = true;
    setSaving(true); setRefreshing(false); setReadError(null); setFeedback(null);
    try {
      const data = await request<Result>(api, "PUT", {
        brandId: source.brandId, url: nextUrl, expectedUrl: edit?.expectedUrl ?? source.customUrl,
      });
      if (generation.current === current) {
        setSources(data.sources); setDraft(null);
        setFeedback({ message: nextUrl ? "已保存提款来源，后台将自动检查。" : "已移除自定义来源，后台将按品牌网址检查。" });
      }
    } catch (error) {
      if (generation.current === current) {
        setFeedback(requestFailure(error));
        if (error instanceof Error && "status" in error && error.status === 409) {
          savingRef.current = false;
          setSaving(false);
          void refresh();
        }
      }
    } finally {
      if (generation.current === current) { savingRef.current = false; setSaving(false); }
    }
  }

  return <section className="cms-settings-form cms-withdrawal-sources" aria-labelledby="cms-withdrawal-sources-title">
    {notice && <div className={`cms-alert ${notice.error ? "cms-error" : "cms-success"}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.message}</span>{notice.expired && <a className="cms-reauth" href={signInPath} target="_top">重新登入 ↗</a>}
    </div>}
    <div className="cms-settings-panel">
      <div>
        <h2 id="cms-withdrawal-sources-title">提款来源网址</h2>
        <p>留空时会使用品牌网址。如果网址带有 /RF123 这类推广编号，系统会检查同一品牌的主页。你也可以填写其他公开提款页面的网址。</p>
        <button type="button" className="cms-secondary" disabled={refreshing || saving} onClick={() => void refresh()}>
          <RefreshCw size={15} className={refreshing ? "cms-spin" : undefined} />刷新状态
        </button>
      </div>
      {source ? <form className="cms-settings-fields" onSubmit={event => {
        event.preventDefault();
        if (url.trim() && url.trim() !== source.customUrl) void save(url.trim());
      }}>
        <label>选择品牌
          <select value={source.brandId} disabled={saving} onChange={event => {
            setSelectedId(event.target.value); setDraft(null); setFeedback(null);
          }}>
            {sources?.map(item => <option key={item.brandId} value={item.brandId}>{item.brandName}</option>)}
          </select>
        </label>
        <dl className="cms-withdrawal-summary">
          <div><dt>实际检查网址{source.customUrl ? "（自定义）" : ""}</dt><dd>{source.effectiveUrl || "未设置"}</dd></div>
          <div><dt>识别状态</dt><dd>{labels[source.status]}</dd></div>
          <div><dt>提款记录</dt><dd>{source.status === "restricted" ? "未能读取" : source.recordCount + " 条"}</dd></div>
          <div><dt>最近检查（MYT）</dt><dd>{source.checkedAt === null ? "尚未检查" : dateFormat.format(source.checkedAt)}</dd></div>
        </dl>
        {source.status === "restricted" && <p>品牌网站限制了服务器所在地区的访问。这次未能读取提款列表。后台每 1 分钟自动重试，无需刷新网页。请向品牌方索取允许本服务器读取的官方提款数据网址，或请品牌方开放访问。</p>}
        <label>自定义提款来源网址
          <input type="url" inputMode="url" maxLength={2048} autoComplete="off" spellCheck={false} disabled={saving}
            value={url} placeholder="https://…" onChange={event => {
              setDraft({ brandId: source.brandId, expectedUrl: edit ? edit.expectedUrl : source.customUrl, value: event.target.value });
              setFeedback(null);
            }} />
        </label>
        {conflict && <p role="status">已保存的网址有变动。请先载入最新网址，再继续编辑。</p>}
        <div className="cms-withdrawal-actions">
          {conflict
            ? <button type="button" className="cms-secondary" onClick={() => { setDraft(null); setFeedback(null); }}>载入最新网址</button>
            : <button type="submit" className="cms-primary" disabled={saving || !url.trim() || url.trim() === source.customUrl}>
              {saving ? <LoaderCircle size={16} className="cms-spin" /> : <Check size={16} />}保存来源网址
            </button>}
          {source.customUrl && <button type="button" className="cms-secondary" disabled={saving || conflict} onClick={() => void save(null)}>移除自定义来源</button>}
        </div>
      </form> : <p role="status">{sources === null ? (readError ? "未能加载来源列表。" : "正在加载来源列表…") : "目前没有已上架的品牌。"}</p>}
    </div>
  </section>;
}
