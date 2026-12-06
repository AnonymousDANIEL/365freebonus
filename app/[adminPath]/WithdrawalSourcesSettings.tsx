"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Check, ChevronRight, CircleAlert, Clock3, Database, Link2, LoaderCircle, RefreshCw, Search, Trash2, X } from "lucide-react";
import { subscribeWithdrawalChanges, type WithdrawalLiveState } from "../lib/withdrawal-live-client";
import { formatWithdrawalAmount } from "../lib/withdrawal-format";
import type { AdminWithdrawalSource } from "../lib/withdrawal-types";
import "./withdrawal-sources-admin.css";

type AdminRequest = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type Result = { sources: AdminWithdrawalSource[] };
type Records = AdminWithdrawalSource["recentRecords"];
type FullResult = { brandId: string; revision?: string; verifiedAt: number | null; records: Records };
type Expanded = { key: string; state: "loading"; records?: Records } | { key: string; state: "ready"; records: Records } | { key: string; state: "error"; feedback: Feedback };
type Feedback = { message: string; error?: boolean; expired?: boolean };
type Draft = { brandId: string; value: string; expectedUrl: string | null };
const api = "/api/admin/withdrawal-sources";
const labels = {
  unconfigured: "未设置来源", pending: "等待检查", checking: "检查中", ok: "已读取", empty: "来源暂无记录",
  unsupported: "未识别列表", restricted: "地区限制", failed: "读取失败",
} satisfies Record<AdminWithdrawalSource["status"], string>;
const hints = {
  unconfigured: "先保存此品牌的提款来源网址，后台才会开始检查。",
  pending: "来源已保存，正在等待后台第一次检查。", checking: "后台正在读取提款来源。",
  ok: "已从该来源识别出提款记录。后台检测到变化时会通知此页。", empty: "已读取来源的提款列表，目前没有记录。",
  unsupported: "此网址没有可识别的公开提款列表。请核对网址是否指向展示提款的页面或数据接口。",
  restricted: "来源网站限制了服务器所在地区的访问。后台每 1 分钟自动重试。可向品牌方申请开放访问，或填写其提供的官方数据网址。",
  failed: "这次未能完成读取，后台将自动重试。",
} satisfies Record<AdminWithdrawalSource["status"], string>;
const statusOf = (source: AdminWithdrawalSource) => source.customUrl ? source.status : "unconfigured";
const isAttention = (status: AdminWithdrawalSource["status"]) => ["restricted", "unsupported", "failed"].includes(status);
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Kuala_Lumpur", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function expandableSnapshot(source: AdminWithdrawalSource | undefined) {
  return source?.customUrl && source.recentRecords?.length && source.recordCount > source.recentRecords.length
    ? JSON.stringify([source.brandId, source.customUrl, source.revision ?? source.verifiedAt, source.recordCount]) : "";
}

function requestFailure(error: unknown): Feedback {
  return {
    message: error instanceof Error ? error.message : "无法连接服务器，请稍后重试。",
    error: true, expired: error instanceof Error && "status" in error && error.status === 401,
  };
}

export default function WithdrawalSourcesSettings({ request, signInPath }: { request: AdminRequest; signInPath: string }) {
  const [sources, setSources] = useState<AdminWithdrawalSource[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [readError, setReadError] = useState<Feedback | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [liveState, setLiveState] = useState<WithdrawalLiveState>("connecting");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState<Expanded | null>(null);
  const recordRequest = useRef(0);
  const openList = useRef<{ brandId: string; url: string | null; key: string } | null>(null);
  const generation = useRef(0);
  const savingRef = useRef(false);
  const refreshAfterSave = useRef(false);
  const source = sources?.find(row => row.brandId === selectedId) ?? sources?.[0];
  const edit = source ? drafts[source.brandId] : undefined;
  const term = query.trim().toLowerCase();
  const visibleSources = (sources ?? []).filter(row => row.brandName.toLowerCase().includes(term) || row.customUrl?.toLowerCase().includes(term));
  const configured = (sources ?? []).filter(row => row.customUrl).length;
  const available = (sources ?? []).filter(row => row.customUrl && row.recordCount > 0).length;
  const status = source ? statusOf(source) : null;
  const recent = source?.customUrl ? source.recentRecords ?? [] : [];
  const snapshot = expandableSnapshot(source);
  const full = snapshot && expanded?.key === snapshot ? expanded : null;
  const fullRows = full && "records" in full ? full.records : undefined;
  const displayed = fullRows ?? recent;
  const collapse = useCallback(() => { recordRequest.current++; openList.current = null; setExpanded(null); }, []);
  const formatDate = (value: number | null | undefined) => value ? dateFormat.format(value) : "—";
  const discardDraft = (id: string) => setDrafts(old => { const next = { ...old }; delete next[id]; return next; });
  const url = edit?.value ?? source?.customUrl ?? "";
  const conflict = Boolean(edit && edit.expectedUrl !== source?.customUrl);
  const notice = readError ?? feedback;

  const loadRecords = useCallback(async (source: AdminWithdrawalSource, snapshot: string, keepExpanded = false) => {
    openList.current = { brandId: source.brandId, url: source.customUrl, key: snapshot };
    const id = ++recordRequest.current;
    setExpanded(old => ({ key: snapshot, state: "loading",
      records: keepExpanded && old && "records" in old ? old.records : undefined }));
    try {
      const data = await request<FullResult>(api + "?recordsFor=" + encodeURIComponent(source.brandId));
      if (id !== recordRequest.current) return;
      if (data.brandId !== source.brandId || (source.revision ? data.revision !== source.revision : data.verifiedAt !== source.verifiedAt) || data.records.length !== source.recordCount
        || source.recentRecords.some((row, i) => row.id !== data.records[i]?.id || row.amount !== data.records[i]?.amount
          || row.currency !== data.records[i]?.currency || (row.game ?? null) !== (data.records[i]?.game ?? null))) {
        setExpanded({ key: snapshot, state: "error", feedback: { message: "提款记录已更新，请刷新状态后重新查看。" } });
        return "changed";
      }
      setExpanded({ key: snapshot, state: "ready", records: data.records });
    } catch (error) {
      if (id === recordRequest.current) setExpanded({ key: snapshot, state: "error", feedback: requestFailure(error) });
    }
  }, [request]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (savingRef.current) { refreshAfterSave.current = true; return; }
    const current = ++generation.current;
    setRefreshing(true);
    try {
      const data = await request<Result>(api, "GET", undefined, signal);
      if (generation.current === current && !signal?.aborted) {
        setSources(data.sources); setReadError(null);
        const opened = openList.current;
        if (opened) {
          const updated = data.sources.find(row => row.brandId === opened.brandId && row.customUrl === opened.url);
          const nextKey = expandableSnapshot(updated);
          if (!updated || !nextKey) collapse();
          else if (nextKey !== opened.key) void loadRecords(updated, nextKey, true);
        }
      }
    } catch (error) {
      if (generation.current === current && !signal?.aborted) {
        const failure = requestFailure(error);
        setReadError(failure);
        if (failure.expired) { setSources([]); collapse(); return; }
      }
      if (signal) throw error;
    } finally {
      if (generation.current === current) setRefreshing(false);
    }
  }, [request, collapse, loadRecords]);

  useEffect(() => {
    const unsubscribe = subscribeWithdrawalChanges(api + "/events", refresh, setLiveState);
    return () => { generation.current++; recordRequest.current++; unsubscribe(); };
  }, [refresh]);

  async function save(nextUrl: string | null) {
    if (!source || savingRef.current || conflict) return;
    const current = ++generation.current;
    collapse();
    savingRef.current = true;
    setSaving(true); setRefreshing(false); setReadError(null); setFeedback(null);
    try {
      const data = await request<Result>(api, "PUT", {
        brandId: source.brandId, url: nextUrl, expectedUrl: edit?.expectedUrl ?? source.customUrl,
      });
      if (generation.current === current) {
        setSources(data.sources); discardDraft(source.brandId);
        setFeedback({ message: nextUrl ? "已保存提款来源，后台将自动检查。" : "已移除提款来源，此品牌已停止检查。" });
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
      if (generation.current === current) {
        savingRef.current = false; setSaving(false);
        if (refreshAfterSave.current) { refreshAfterSave.current = false; void refresh(); }
      }
    }
  }

  return <section className="wd-workspace" aria-labelledby="wd-title">
    <header className="wd-overview">
      <div className="wd-heading-group">
        <span className="wd-section-icon" aria-hidden="true"><Activity size={22} /></span>
        <div><h2 id="wd-title">提款来源管理</h2><p>为每个品牌设置独立的提款来源，查看读取状态和记录。</p></div>
      </div>
      <button type="button" className="cms-secondary" disabled={refreshing || saving} onClick={() => void refresh()}>
        <RefreshCw size={15} className={refreshing ? "cms-spin" : undefined} />刷新状态
      </button>
      <dl className="wd-overview-stats">
        <div><dt>上架品牌</dt><dd>{sources?.length ?? "—"}</dd></div>
        <div><dt>已设置来源</dt><dd>{sources ? configured : "—"}</dd></div>
        <div><dt>有提款记录的品牌</dt><dd>{sources ? available : "—"}</dd></div>
      </dl>
    </header>
    {notice && <div className={`cms-alert ${notice.error ? "cms-error" : "cms-success"}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.message}</span>{notice.expired && <a className="cms-reauth" href={signInPath} target="_top">重新登入 ↗</a>}
    </div>}
    <div className="wd-layout">
      <aside className="wd-list-panel" aria-labelledby="wd-brands-heading">
        <div className="wd-list-intro">
          <div className="wd-list-title"><h3 id="wd-brands-heading">品牌列表</h3><span>{visibleSources.length}</span></div>
          <div className="wd-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" aria-label="搜索品牌或提款来源" placeholder="搜索品牌或来源网址" value={query} onChange={e => setQuery(e.target.value)} />
            {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}><X size={15} /></button>}
          </div>
        </div>
        <ul className="wd-brands">
          {visibleSources.map(row => {
            const rowStatus = statusOf(row);
            return <li key={row.brandId}><button type="button" disabled={saving} aria-pressed={source?.brandId === row.brandId}
              onClick={() => { if (source?.brandId !== row.brandId) collapse(); setSelectedId(row.brandId); setFeedback(null); }}>
              <span className="wd-brand-main"><strong>{row.brandName}</strong><small className={`wd-line-status wd-state-${rowStatus}`}>
                {labels[rowStatus]}{row.customUrl && (row.recordCount > 0 || rowStatus === "empty") ? ` · ${row.recordCount} 条` : ""}
              </small></span><ChevronRight size={15} aria-hidden="true" />
            </button></li>;
          })}
        </ul>
        {!visibleSources.length && <p className="wd-list-empty">{sources === null ? readError ? "无法加载品牌列表。" : "正在加载品牌列表…" : term ? "没有匹配的品牌。" : "目前没有已上架的品牌。"}</p>}
      </aside>
      {source && status ? <div className="wd-detail">
        <section className="wd-card" aria-labelledby="wd-source-heading">
          <header className="wd-card-head">
            <div className="wd-heading-group"><span className="wd-section-icon" aria-hidden="true"><Link2 size={18} /></span>
              <div><span className="wd-kicker">当前品牌</span><h3 id="wd-source-heading">{source.brandName}</h3></div></div>
            <span className={`wd-badge wd-line-status wd-state-${status}`}>{labels[status]}</span>
          </header>
          <form className="wd-source-form" onSubmit={event => {
            event.preventDefault();
            if (url.trim() && url.trim() !== source.customUrl) void save(url.trim());
          }}>
            <label htmlFor="wd-source-url">提款来源网址</label>
            <input id="wd-source-url" type="url" inputMode="url" maxLength={2048} autoComplete="off" spellCheck={false} disabled={saving}
              aria-describedby="wd-url-help" value={url} placeholder="https://…" onChange={event => {
                const value = event.target.value;
                setDrafts(old => ({ ...old, [source.brandId]: { brandId: source.brandId, expectedUrl: edit ? edit.expectedUrl : source.customUrl, value } }));
                setFeedback(null);
              }} />
            <p id="wd-url-help">填写公开展示 Live Withdraw 的主页、专页或数据网址。未设置来源的品牌不会被检查。顾客使用的访问链接在「品牌管理」单独设置。</p>
            {conflict && <p className="wd-warning" role="status">此品牌的来源网址已在别处更改，请先载入已保存的网址。</p>}
            <div className="wd-form-actions">
              {conflict ? <button type="button" className="cms-secondary" onClick={() => { discardDraft(source.brandId); setFeedback(null); }}>载入最新网址</button>
                : <button type="submit" className="cms-primary" disabled={saving || !url.trim() || url.trim() === source.customUrl}>
                  {saving ? <LoaderCircle size={15} className="cms-spin" /> : <Check size={15} />}保存提款来源</button>}
              {source.customUrl && <button type="button" className="wd-remove" disabled={saving || conflict} onClick={() => void save(null)}>
                <Trash2 size={14} />移除来源</button>}
            </div>
            {edit && url.trim() !== source.customUrl && source.customUrl && <p className="wd-current-url">当前已保存的来源 <bdi>{source.customUrl}</bdi></p>}
          </form>
        </section>
        <section className="wd-card" aria-labelledby="wd-records-heading">
          <header className="wd-card-head"><div className="wd-heading-group"><span className="wd-section-icon" aria-hidden="true"><Database size={18} /></span>
            <div><h3 id="wd-records-heading">提款记录</h3><span className="wd-kicker">金额和游戏名称来自该品牌的提款来源</span></div></div>
            {(recent.length > 0 || status === "empty") && <span className="wd-record-count">{source.recordCount} 条</span>}
          </header>
          <div className="wd-report">
            <dl className="wd-dates">
              <div><dt><Clock3 size={14} aria-hidden="true" />上次同步时的来源检查（MYT）</dt><dd>{formatDate(source.checkedAt)}</dd></div>
              <div><dt>列表更新</dt><dd>{status === "unconfigured" ? "未设置来源" : liveState === "live" ? "检测到变化即更新"
                : liveState === "connecting" ? "正在连接实时通知…" : liveState === "fallback" ? "兼容模式 · 自动检查变化" : "正在重连 · 暂用定时检查"}</dd></div>
              {isAttention(status) && <div><dt>来源重试</dt><dd>后台自动重试</dd></div>}
            </dl>
            <div className={`wd-result-note${isAttention(status) ? " wd-result-warn" : ""}`}>
              {isAttention(status) ? <CircleAlert size={17} aria-hidden="true" /> : <Activity size={17} aria-hidden="true" />}
              <p>{hints[status]}</p>
            </div>
            {recent.length > 0 && <>
              <div className="wd-records-meta"><span>{fullRows ? "全部" : "最近"} {displayed.length} 条</span><span>上次同步时的成功读取（MYT） {formatDate(source.verifiedAt)}</span></div>
              <table className="wd-records"><thead><tr><th scope="col">提款金额</th><th scope="col">游戏</th></tr></thead>
                <tbody>{displayed.map(row => <tr key={row.id}><td><span>{row.currency}</span> {formatWithdrawalAmount(row.amount)}</td><td>{row.game || "—"}</td></tr>)}</tbody>
              </table>
              {snapshot && <div className="wd-form-actions">
                <button type="button" className="cms-secondary" aria-expanded={!!fullRows}
                  disabled={full?.state === "loading" && !fullRows} onClick={fullRows ? collapse : () => void loadRecords(source, snapshot).then(result => { if (result === "changed") void refresh(); })}>
                  {fullRows ? "收起记录" : full?.state === "loading" ? "正在读取全部记录…" : `查看全部 ${source.recordCount} 条`}
                </button>
                {full?.state === "error" && <p className="wd-records-meta" role="alert">{full.feedback.message}
                  {full.feedback.expired && <a className="cms-reauth" href={signInPath} target="_top">重新登入 ↗</a>}
                </p>}
              </div>}
            </>}
          </div>
        </section>
      </div> : <div className="wd-card wd-detail-empty"><Database size={22} aria-hidden="true" /><p>{sources === null ? "正在等待读取结果。" : "有已上架的品牌后，可在这里设置提款来源。"}</p></div>}
    </div>
  </section>;
}
