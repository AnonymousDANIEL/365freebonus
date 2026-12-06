"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, LoaderCircle, Pencil, Plus, Trash2 } from "lucide-react";
import "./telegram-keywords-admin.css";
import "./telegram-relay-admin.css";
import TelegramPersonalAccount from "./TelegramPersonalAccount";
import TelegramJoinGate from "./TelegramJoinGate";

type CaptionWatchStatus = {
  watched: number; lastCheckedAt: number | null; nextCheckAt: number | null;
  pending: number; checking: number; consistent: number; mismatch: number; waiting: number; lastError: string;
  cycle?: { enabled: boolean; cycleNumber: number; position: number; total: number; completed: number;
    mode?: "overlapping"; windowMinutes?: number; checkIntervalSeconds?: number; active?: number; nextExpiryAt?: number | null;
    verifiedChecks?: number; expiredUnverified?: number; superseded?: number; due?: number; overdue?: number;
    currentStartedAt: number | null; cycleStartedAt: number | null; nextCycleAt: number | null;
    nextAttemptAt: number | null; currentState: string; lastReason: string; sourceEvidence?: "source_read" | "bot_updates" | null } | null;
};
type RelayStatus = {
  enabled: boolean; chatId: string; ready: boolean; captionWatchEnabled: boolean; captionWatchIntervalSeconds: number;
  captionWatch?: CaptionWatchStatus;
  counts: { pending: number; sending: number; sent: number; failed: number; unknown: number; cancelled: number; skipped: number };
  lastError: string; lastPolledAt: number | null;
};
type WelcomeDraft = { enabled: boolean; chatId: string; message: string };
type FollowupPreferences = { enabled: boolean; message: string };
type FollowupStatus = FollowupPreferences & {
  delayMinutes: 60;
  counts: { pending: number; sent: number; failed: number; unknown: number; cancelled: number };
  lastError: string;
};
type UpdatesStatus = { enabled: boolean; counts: { pending: number; sending: number; sent: number; failed: number; unknown: number; cancelled: number }; lastError: string };
type ChatBotPreferences = { keywordEnabled: boolean; privateEnabled: boolean; privateStartMessage: string; followup: FollowupPreferences; updates: { enabled: boolean } };
type TelegramConfig = {
  enabled: boolean;
  chatId: string;
  hasToken: boolean;
  promotionMessage: string;
  relay: RelayStatus;
  counts: { pending: number; sending: number; sent: number; failed: number; unknown: number; skipped: number };
  lastError: string;
  welcome: WelcomeDraft & { sent: number; lastPolledAt: number | null; lastError: string };
  chatBot: Omit<ChatBotPreferences, "followup" | "updates"> & { hasToken: boolean; keywordReplies: number; privateReplies: number; followup: FollowupStatus; updates: UpdatesStatus };
};
type TelegramDraft = Pick<TelegramConfig, "enabled" | "chatId" | "promotionMessage"> & {
  token: string;
  relay: Pick<RelayStatus, "enabled" | "chatId" | "captionWatchEnabled" | "captionWatchIntervalSeconds">;
  welcome: WelcomeDraft;
  chatBot: ChatBotPreferences & { token: string };
};
type KeywordRule = { id: number; keyword: string; matchMode: "exact" | "contains"; response: string; showButton: boolean };
type KeywordDraft = Omit<KeywordRule, "id"> & { id?: number };
type Notice = { message: string; error?: boolean; sessionExpired?: boolean };
type AdminRequest = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type AdminProps = { request: AdminRequest; signInPath: string };
export type TelegramSettingsView = "notifications" | "relay" | "sources" | "chatbot" | "private" | "updates" | "followup" | "keywords" | "joinGate";
type TelegramSettingsProps = AdminProps & { view?: TelegramSettingsView | "all" };

const endpoint = "/api/admin/telegram";
const keywordsEndpoint = `${endpoint}/keywords`;
const privateStartUrl = "https://t.me/FreeBonus365ChatBot?start=welcome";
const keywordLimit = 120;
const messageLimit = 2000;
const initialDraft: TelegramDraft = {
  enabled: false, chatId: "", token: "", promotionMessage: "",
  relay: { enabled: false, chatId: "@join365freebonusgroup", captionWatchEnabled: true, captionWatchIntervalSeconds: 30 },
  welcome: { enabled: false, chatId: "", message: "" },
  chatBot: { token: "", keywordEnabled: false, privateEnabled: false, privateStartMessage: "", followup: { enabled: false, message: "" }, updates: { enabled: false } },
};
const initialKeyword: KeywordDraft = { keyword: "", matchMode: "exact", response: "", showButton: true };
const keywordModes = [
  { showButton: true, title: "按键关键字", description: "显示在 Telegram 私聊底部菜单，顾客直接点击即可获得回复，无需先输入关键字。", add: "添加按键关键字", empty: "尚未添加按键关键字。" },
  { showButton: false, title: "文字关键字（不显示按键）", description: "根据顾客输入的关键字回复，不加入底部菜单，也不会收起已有菜单。", add: "添加文字关键字", empty: "尚未添加文字关键字。" },
] as const;
const matchLabels = { exact: "完全匹配", contains: "包含关键词" } as const;
const deliveryLabels = { pending: "待发送", sending: "发送中", sent: "已发送", failed: "发送失败", unknown: "待确认", skipped: "已跳过" } as const;
const followupLabels = { pending: "待跟进", sent: "已发送", failed: "发送失败", unknown: "待确认", cancelled: "无需跟进 / 已取消" } as const;
const pollTimeFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Kuala_Lumpur", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function draftFromConfig({ enabled, chatId, promotionMessage, relay, welcome, chatBot }: TelegramConfig): TelegramDraft {
  return {
    enabled, chatId, promotionMessage, token: "",
    relay: { enabled: relay?.enabled ?? false, chatId: relay?.chatId || "@join365freebonusgroup",
      captionWatchEnabled: relay?.captionWatchEnabled ?? true, captionWatchIntervalSeconds: relay?.captionWatchIntervalSeconds ?? 30 },
    welcome: { enabled: welcome.enabled, chatId: welcome.chatId, message: welcome.message },
    chatBot: {
      token: "", keywordEnabled: chatBot.keywordEnabled,
      privateEnabled: chatBot.privateEnabled, privateStartMessage: chatBot.privateStartMessage,
      followup: { enabled: chatBot.followup?.enabled ?? false, message: chatBot.followup?.message ?? "" },
      updates: { enabled: chatBot.updates?.enabled ?? false },
    },
  };
}

function draftForView(view: TelegramSettingsView | "all", draft: TelegramDraft, config: TelegramConfig): TelegramDraft {
  if (view === "all") return draft;
  const saved = draftFromConfig(config);
  if (view === "notifications") return { ...saved, enabled: draft.enabled, chatId: draft.chatId, promotionMessage: draft.promotionMessage, token: draft.token };
  if (view === "relay") return { ...saved, relay: draft.relay, token: draft.token };
  const chatBot = { ...saved.chatBot, token: draft.chatBot.token };
  if (view === "chatbot") return { ...saved, welcome: draft.welcome, chatBot: { ...chatBot, keywordEnabled: draft.chatBot.keywordEnabled } };
  if (view === "private") return { ...saved, chatBot: { ...chatBot, privateEnabled: draft.chatBot.privateEnabled, privateStartMessage: draft.chatBot.privateStartMessage,
    updates: { enabled: draft.chatBot.privateEnabled && saved.chatBot.updates.enabled },
    followup: { ...saved.chatBot.followup, enabled: draft.chatBot.privateEnabled && saved.chatBot.followup.enabled } } };
  if (view === "updates") return { ...saved, chatBot: { ...chatBot, updates: draft.chatBot.updates } };
  if (view === "followup") return { ...saved, chatBot: { ...chatBot, followup: draft.chatBot.followup } };
  return saved;
}

function mergeSavedView(view: TelegramSettingsView | "all", draft: TelegramDraft, result: TelegramConfig): TelegramDraft {
  const saved = draftFromConfig(result);
  if (view === "all") return saved;
  if (view === "notifications") return { ...draft, enabled: saved.enabled, chatId: saved.chatId, promotionMessage: saved.promotionMessage, token: "" };
  if (view === "relay") return { ...draft, relay: saved.relay, token: "" };
  if (view === "chatbot") return { ...draft, welcome: saved.welcome, chatBot: { ...draft.chatBot, token: "", keywordEnabled: saved.chatBot.keywordEnabled } };
  if (view === "private") return { ...draft, chatBot: { ...draft.chatBot, token: "", privateEnabled: saved.chatBot.privateEnabled, privateStartMessage: saved.chatBot.privateStartMessage,
    ...(!saved.chatBot.privateEnabled ? { updates: { enabled: false }, followup: { ...draft.chatBot.followup, enabled: false } } : {}) } };
  if (view === "updates") return { ...draft, chatBot: { ...draft.chatBot, token: "", updates: saved.chatBot.updates } };
  if (view === "followup") return { ...draft, chatBot: { ...draft.chatBot, token: "", followup: saved.chatBot.followup } };
  return draft;
}

function requestFailure(error: unknown): Notice {
  return {
    message: error instanceof Error ? error.message : "暂时无法连接，请稍后重试。",
    error: true,
    sessionExpired: error instanceof Error && "status" in error && error.status === 401,
  };
}

function TelegramNotice({ notice, signInPath }: { notice: Notice | null; signInPath: string }) {
  if (!notice) return null;
  return <div className={`cms-alert ${notice.error ? "cms-error" : "cms-success"}`} role={notice.error ? "alert" : "status"}>
    <span>{notice.message}</span>
    {notice.sessionExpired && <a className="cms-reauth" href={signInPath} target="_top">重新登入 ↗</a>}
  </div>;
}

function TelegramKeywordRules({ request, signInPath }: AdminProps) {
  const [rules, setRules] = useState<KeywordRule[] | null>(null);
  const [editing, setEditing] = useState<KeywordDraft | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const editorRef = useRef<HTMLFormElement>(null);
  const editorOpen = Boolean(editing);

  useEffect(() => {
    if (!editorOpen) return;
    editorRef.current?.scrollIntoView({ block: "nearest" });
    editorRef.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [editorOpen, editing?.id]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setNotice(null);
    request<{ rules: KeywordRule[] }>(keywordsEndpoint).then(result => {
      if (active) setRules(result.rules.map(rule => ({ ...rule, showButton: rule.showButton !== false })));
    }).catch(error => {
      if (active) setNotice(requestFailure(error));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [request, reload]);

  async function saveRule(event: FormEvent) {
    event.preventDefault();
    if (!editing || busy) return;
    const { id, matchMode, showButton } = editing;
    const keyword = editing.keyword.trim();
    const response = editing.response.trim();
    if (!keyword || !response) {
      setNotice({ message: "请填写关键词和回复文案。", error: true });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const payload = { keyword, matchMode, response, showButton };
      const result = await request<{ rule: KeywordRule }>(keywordsEndpoint, id === undefined ? "POST" : "PUT",
        id === undefined ? payload : { id, ...payload });
      setRules(current => {
        const list = current ?? [];
        return id === undefined ? [...list, result.rule] : list.map(rule => rule.id === id ? result.rule : rule);
      });
      setEditing(null);
      setNotice({ message: showButton ? "按键关键字已保存。已有 Telegram 私聊发送 /menu，即可刷新底部菜单。" : "文字关键字已保存，顾客输入匹配内容后会自动回复。" });
    } catch (error) {
      setNotice(requestFailure(error));
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(rule: KeywordRule) {
    if (busy || !window.confirm(`删除关键词规则「${rule.keyword}」？`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const { id } = await request<{ id: number }>(keywordsEndpoint, "DELETE", { id: rule.id });
      setRules(current => current?.filter(item => item.id !== id) ?? []);
      setNotice({ message: "关键词规则已删除。已有 Telegram 私聊发送 /menu 可刷新底部菜单。" });
    } catch (error) {
      setNotice(requestFailure(error));
    } finally {
      setBusy(false);
    }
  }

  function openRule(rule: KeywordDraft) {
    setNotice(null);
    setEditing({ ...rule });
  }

  return <section className="cms-settings-form cms-telegram-settings cms-telegram-keywords" aria-labelledby="telegram-keywords-title">
    <div className="cms-settings-panel">
      <div>
        <h2 id="telegram-keywords-title">关键词回复规则</h2>
        <p>按键与文字规则分开管理，可随时添加、编辑或删除。两类规则都支持群组和私聊文字匹配；按键仅显示在 1 对 1 私聊底部菜单。</p>
      </div>
      <div className="cms-settings-fields">
        <TelegramNotice notice={notice} signInPath={signInPath} />
        {loading ? <p className="cms-telegram-loading" role="status"><LoaderCircle size={16} className="cms-spin" />正在加载关键词规则…</p> : rules === null ?
          <div><button type="button" className="cms-secondary" onClick={() => setReload(previous => previous + 1)}>重新加载规则</button></div> : <>
            {editing && <form ref={editorRef} className="cms-settings-form cms-telegram-keyword-editor" onSubmit={saveRule}>
              <fieldset className="cms-settings-fields" disabled={busy}>
                <h3>{editing.id === undefined ? (editing.showButton ? "添加按键关键字" : "添加文字关键字") : "编辑关键词规则"}</h3>
                <label>显示方式
                  <select value={editing.showButton ? "button" : "text"}
                    onChange={event => setEditing({ ...editing, showButton: event.target.value === "button" })}>
                    <option value="button">按键关键字</option>
                    <option value="text">文字关键字（不显示按键）</option>
                  </select>
                  <small>更改显示方式后，保存即可将规则移到对应分类；文字匹配方式保持独立。</small>
                </label>
                <div className="cms-form-grid">
                  <label>关键词
                    <input required maxLength={keywordLimit} value={editing.keyword} placeholder="例如 bonus"
                      onChange={event => setEditing({ ...editing, keyword: event.target.value })} />
                  </label>
                  <label>匹配方式
                    <select value={editing.matchMode} onChange={event => setEditing({ ...editing, matchMode: event.target.value as KeywordRule["matchMode"] })}>
                      {Object.entries(matchLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                </div>
                <label>回复文案
                  <textarea required rows={4} maxLength={messageLimit} value={editing.response}
                    onChange={event => setEditing({ ...editing, response: event.target.value })} />
                  <small>{editing.response.length} / {messageLimit}</small>
                </label>
                <div className="cms-telegram-delivery">
                  <button className="cms-primary" type="submit">{busy ? <LoaderCircle size={16} className="cms-spin" /> : <Check size={16} />}{busy ? "正在保存…" : "保存规则"}</button>
                  <button className="cms-secondary" type="button" onClick={() => setEditing(null)}>取消</button>
                </div>
              </fieldset>
            </form>}
            <div className="cms-telegram-keyword-groups">
              {keywordModes.map(mode => {
                const groupedRules = rules.filter(rule => rule.showButton === mode.showButton);
                const groupId = mode.showButton ? "telegram-button-keywords" : "telegram-text-keywords";
                return <section className="cms-telegram-keyword-group" key={groupId} aria-labelledby={groupId}>
                  <div className="cms-telegram-keyword-group-heading">
                    <div><h3 id={groupId}>{mode.title}<span className="cms-telegram-keyword-count">{groupedRules.length}</span></h3><p>{mode.description}</p></div>
                    <button type="button" className="cms-secondary" disabled={busy || Boolean(editing)}
                      onClick={() => openRule({ ...initialKeyword, showButton: mode.showButton })}><Plus size={16} />{mode.add}</button>
                  </div>
                  {groupedRules.length ? <ul className="cms-brand-panel cms-telegram-keyword-list">
                    {groupedRules.map(rule => <li key={rule.id}>
                      <div className="cms-telegram-keyword-summary">
                        <strong>{rule.keyword}</strong>
                        <small>{matchLabels[rule.matchMode]}</small>
                        <p>{rule.response}</p>
                      </div>
                      <div className="cms-row-actions">
                        <button type="button" disabled={busy || Boolean(editing)} aria-label={`编辑规则 ${rule.keyword}`} onClick={() => openRule(rule)}><Pencil size={15} /></button>
                        <button type="button" className="cms-delete" disabled={busy || Boolean(editing)} aria-label={`删除规则 ${rule.keyword}`} onClick={() => void deleteRule(rule)}><Trash2 size={15} /></button>
                      </div>
                    </li>)}
                  </ul> : <p className="cms-telegram-keyword-empty">{mode.empty}</p>}
                </section>;
              })}
            </div>
          </>}
      </div>
    </div>
  </section>;
}

export default function TelegramGroupSettings({ request, signInPath, view: requestedView = "all" }: TelegramSettingsProps) {
  const view = requestedView === "sources" ? "relay" : requestedView;
  const [config, setConfig] = useState<TelegramConfig | null>(null);
  const [draft, setDraft] = useState<TelegramDraft>(initialDraft);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reload, setReload] = useState(0);
  const alive = useRef(false);
  const busy = useRef(false);
  const requestVersion = useRef(0);
  const pollBusy = useRef(false);
  const requestRef = useRef(request);
  requestRef.current = request;

  useEffect(() => {
    let active = true;
    alive.current = true;
    setLoading(true);
    setNotice(null);
    requestRef.current<TelegramConfig>(endpoint).then(result => {
      if (!active) return;
      setConfig(result);
      setDraft(draftFromConfig(result));
    }).catch(error => {
      if (active) setNotice(requestFailure(error));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; alive.current = false; };
  }, [reload]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || busy.current || pollBusy.current) return;
      const version = requestVersion.current;
      pollBusy.current = true;
      requestRef.current<TelegramConfig>(endpoint).then(result => {
        if (alive.current && version === requestVersion.current && !busy.current) setConfig(result);
      }).catch(error => {
        if (alive.current && version === requestVersion.current && error instanceof Error && "status" in error && error.status === 401) {
          setNotice(requestFailure(error));
        }
      }).finally(() => { pollBusy.current = false; });
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!config || loading || saving || refreshing || busy.current) return;
    const editing = draftForView(view, draft, config);
    const chatId = editing.chatId.trim();
    const token = editing.token.trim();
    const relay = { ...editing.relay, chatId: editing.relay.chatId.trim() };
    const { token: chatTokenInput, keywordEnabled, privateEnabled, privateStartMessage, followup, updates } = editing.chatBot;
    const chatToken = chatTokenInput.trim();
    const welcome = { ...editing.welcome, chatId: editing.welcome.chatId.trim(), message: editing.welcome.message.trim() };
    const targetRequired = welcome.enabled || keywordEnabled;
    if ((editing.enabled || relay.enabled) && !config.hasToken && !token) {
      setNotice({ message: "请填写 @FreeBonus365Bot 的 Token。", error: true });
      return;
    }
    if (relay.enabled && !relay.chatId) {
      setNotice({ message: "请填写群图片转发的目标群组或频道。", error: true });
      return;
    }
    if (editing.enabled && !chatId) {
      setNotice({ message: "请填写品牌通知的发送目标。", error: true });
      return;
    }
    if ((targetRequired || privateEnabled) && !config.chatBot.hasToken && !chatToken) {
      setNotice({ message: "请填写 @FreeBonus365ChatBot 的 Token。", error: true });
      return;
    }
    if (targetRequired && !welcome.chatId) {
      setNotice({ message: "请填写聊天机器人的群组或频道目标。", error: true });
      return;
    }
    if (welcome.enabled && !welcome.message) {
      setNotice({ message: "请填写入群欢迎文案。", error: true });
      return;
    }
    if (updates.enabled && !privateEnabled) {
      setNotice({ message: "请先启用 1 对 1 私聊，再开启私聊品牌更新通知。", error: true });
      return;
    }
    if (followup.enabled && !privateEnabled) {
      setNotice({ message: "请先启用 1 对 1 私聊，再开启未识别消息自动跟进。", error: true });
      return;
    }
    if (followup.enabled && !followup.message.trim()) {
      setNotice({ message: "请填写未识别消息的自动跟进文案。", error: true });
      return;
    }
    setSaving(true);
    busy.current = true;
    requestVersion.current++;
    setNotice(null);
    try {
      const all = view === "all";
      const result = await request<TelegramConfig>(endpoint, "PUT", {
        enabled: editing.enabled, chatId,
        ...(all || view === "notifications" ? { promotionMessage: editing.promotionMessage.trim() } : {}),
        ...(all || view === "relay" ? { relay } : {}),
        ...(all || view === "chatbot" ? { welcome } : {}),
        ...(all || ["chatbot", "private", "updates", "followup"].includes(view) ? { chatBot: {
          keywordEnabled,
          ...(all || view === "private" ? { privateEnabled, privateStartMessage: privateStartMessage.trim() } : {}),
          ...(all || view === "followup" ? { followup: { enabled: followup.enabled, message: followup.message.trim() } } : {}),
          ...(all || view === "updates" ? { updates: { enabled: updates.enabled } } : {}),
          ...(chatToken ? { token: chatToken } : {}),
        } } : {}),
        ...(token && (all || view === "notifications" || view === "relay") ? { token } : {}),
      });
      setConfig(result);
      setDraft(previous => mergeSavedView(view, previous, result));
      setNotice({ message: view === "relay" ? "转发设置已保存。" : "Telegram 设置已保存。" });
    } catch (error) {
      setNotice(requestFailure(error));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  async function refreshStatus() {
    if (loading || saving || refreshing || busy.current) return;
    busy.current = true;
    requestVersion.current++;
    setRefreshing(true);
    setNotice(null);
    try {
      setConfig(await request<TelegramConfig>(endpoint));
    } catch (error) {
      setNotice(requestFailure(error));
    } finally {
      busy.current = false;
      setRefreshing(false);
    }
  }

  const enabled = Boolean(config?.enabled && config.hasToken && config.chatId);
  const connectionStatus = enabled ? "已启用" : config?.enabled ? "请检查设置" : config?.hasToken ? "已停用" : "未配置";
  const savedTargetRequired = Boolean(config?.welcome.enabled || config?.chatBot.keywordEnabled);
  const chatRequested = savedTargetRequired || Boolean(config?.chatBot.privateEnabled);
  const chatEnabled = Boolean(chatRequested && config?.chatBot.hasToken && (!savedTargetRequired || config.welcome.chatId));
  const chatStatus = chatEnabled ? "已启用" : chatRequested ? "请检查设置" : config?.chatBot.hasToken ? "已停用" : "未配置";
  const targetRequired = draft.welcome.enabled || draft.chatBot.keywordEnabled;
  const chatTokenRequired = targetRequired || draft.chatBot.privateEnabled;
  const captionWatch = config?.relay.captionWatch;
  const windowMinutes = captionWatch?.cycle?.windowMinutes ?? 60;
  const checkMinutes = (captionWatch?.cycle?.checkIntervalSeconds ?? 60) / 60;
  const feedback = <TelegramNotice notice={notice} signInPath={signInPath} />;
  const show = (section: TelegramSettingsView) => view === "all" || view === section;

  if (view === "keywords") return <TelegramKeywordRules request={request} signInPath={signInPath} />;
  if (view === "joinGate") return <TelegramJoinGate request={request} signInPath={signInPath} />;

  return <><form className="cms-settings-form cms-telegram-settings" onSubmit={save}>
    <fieldset disabled={loading || saving}>
      {(loading || !config) && <section className="cms-settings-panel" aria-labelledby="telegram-settings-title">
        <div>
          <h2 id="telegram-settings-title">Telegram 机器人设置</h2>
        </div>
        <div className="cms-settings-fields">
          {loading ? <p className="cms-telegram-loading" role="status"><LoaderCircle size={16} className="cms-spin" />正在加载 Telegram 设置…</p> : <>
            {feedback}
            <div><button type="button" className="cms-secondary" onClick={() => setReload(previous => previous + 1)}>重新加载</button></div>
          </>}
        </div>
      </section>}
      {!loading && config && <>
        {show("notifications") && <section className="cms-settings-panel" aria-labelledby="telegram-promotion-title">
          <div>
            <h2 id="telegram-promotion-title">通知机器人</h2>
            <p>品牌进入 Update 或 New 时发送通知。启用或更换目标时，已上线的待发推广会跳过。</p>
            <span className={`cms-telegram-status${enabled ? " cms-telegram-enabled" : ""}`}>{connectionStatus}</span>
          </div>
          <div className="cms-settings-fields">
            <label>@FreeBonus365Bot Token（品牌通知／群图片转发）
              <input type="password" autoComplete="new-password" spellCheck={false} maxLength={160} value={draft.token}
                required={(draft.enabled || draft.relay.enabled) && !config.hasToken} onChange={event => setDraft({ ...draft, token: event.target.value })} />
              <small>{config.hasToken ? "已保存通知机器人的 Token。留空继续使用。" : "填写 BotFather 提供的 @FreeBonus365Bot Token。"}</small>
            </label>
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />
              启用品牌通知
            </label>
            <label>通知群组或频道
              <input type="text" autoComplete="off" spellCheck={false} placeholder="https://t.me/name" maxLength={80}
                required={draft.enabled} value={draft.chatId} onChange={event => setDraft({ ...draft, chatId: event.target.value })} />
              <small>可填写公开 t.me 链接、@用户名或负数 Chat ID。</small>
              <small>机器人需有群组发言权限，或频道管理员发布权限。</small>
            </label>
            <label>品牌通知文案
              <textarea rows={4} maxLength={messageLimit} value={draft.promotionMessage} placeholder="留空使用默认通知文案"
                onChange={event => setDraft({ ...draft, promotionMessage: event.target.value })} />
              <small>可用 {"{category}、{name}、{tagline}、{description}"}。留空使用默认文案，自动加入品牌详细介绍。</small>
              <small>通知附带品牌名称、Visit website 和 Join Now 按钮；Join Now 使用品牌链接，未填写时隐藏。原 {"{link}"} 不再显示文字链接。</small>
              <small>图片或 GIF 文案超过 1,024 个字符时自动缩短，完整介绍可点击品牌名称查看。</small>
              <small>{draft.promotionMessage.length} / {messageLimit}</small>
            </label>
            <dl className="cms-telegram-counts" aria-label="品牌通知记录">
              {Object.entries(deliveryLabels).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{config.counts[key as keyof TelegramConfig["counts"]]}</dd></div>)}
            </dl>
            {config.lastError && <p className="cms-telegram-last-error">最近发送异常 · {config.lastError}</p>}
          </div>
        </section>}
        {show("relay") && <section className="cms-settings-panel cms-relay-panel" aria-labelledby="telegram-relay-title">
          <header className="cms-relay-header">
            <div>
              <h2 id="telegram-relay-title">转发设置</h2>
              <p>已勾选来源频道的照片、视频或 GIF 带有文案时即可转发。</p>
            </div>
            <span className={"cms-relay-pill" + (config.relay.enabled && config.relay.ready ? " is-connected" : "")}>
              <i aria-hidden="true" />{config.relay.enabled ? config.relay.ready ? "目标已连接" : "等待连接" : "已停用"}
            </span>
          </header>

          <div className="cms-relay-settings-grid">
            <section className="cms-relay-card" aria-labelledby="relay-connection-title">
              <div className="cms-relay-card-heading"><h3 id="relay-connection-title">连接与转发设置</h3><span>@FreeBonus365Bot</span></div>
              <label className="cms-relay-toggle">
                <span><strong>启用图片自动转发</strong><small>转发来源频道的新照片、视频和 GIF</small></span>
                <input type="checkbox" role="switch" checked={draft.relay.enabled}
                  onChange={event => setDraft({ ...draft, relay: { ...draft.relay, enabled: event.target.checked } })} />
              </label>
              <label className="cms-relay-field">转发目标群组或频道
                <input type="text" autoComplete="off" spellCheck={false} maxLength={80} required={draft.relay.enabled}
                  value={draft.relay.chatId} placeholder="https://t.me/join365freebonusgroup"
                  onChange={event => setDraft({ ...draft, relay: { ...draft.relay, chatId: event.target.value } })} />
                <small>机器人需要在目标群组或频道发布媒体的权限。</small>
              </label>
              <p className="cms-relay-hint"><a href="#telegram-personal-account-title">选择个人账号来源频道</a></p>
              {view === "relay" && <details className="cms-relay-disclosure cms-relay-credentials" open={!config.hasToken}>
                <summary><strong>机器人凭据</strong><span>{config.hasToken ? "已配置 · 按需更换" : "请配置 Token"}</span></summary>
                <div className="cms-relay-disclosure-body">
                  <label className="cms-relay-field">@FreeBonus365Bot Token（品牌通知／群图片转发）
                    <input type="password" autoComplete="new-password" spellCheck={false} maxLength={160} value={draft.token}
                      required={draft.relay.enabled && !config.hasToken} onChange={event => setDraft({ ...draft, token: event.target.value })} />
                    <small>{config.hasToken ? "已保存通知机器人的 Token。留空继续使用。" : "填写 BotFather 提供的 @FreeBonus365Bot Token。"}</small>
                  </label>
                </div>
              </details>}
            </section>

            <section className="cms-relay-card" aria-labelledby="relay-sync-title">
              <div className="cms-relay-card-heading"><h3 id="relay-sync-title">文案同步与核对</h3><span>保留原帖</span></div>
              <label className="cms-relay-toggle">
                <span><strong>观察并同步来源文案</strong><small>核对文字、格式、Emoji 和按钮</small></span>
                <input type="checkbox" role="switch" checked={draft.relay.captionWatchEnabled}
                  onChange={event => setDraft({ ...draft, relay: { ...draft.relay, captionWatchEnabled: event.target.checked } })} />
              </label>
              <div className="cms-relay-window" aria-label="文案独立检查安排">
                <div><strong>{windowMinutes}<span>分钟</span></strong><small>每条观察时长</small></div>
                <div><strong>{checkMinutes}<span>分钟</span></strong><small>核对间隔</small></div>
              </div>
              <p className="cms-relay-hint">发送后，每条独立检查 {windowMinutes} 分钟 · 每 {checkMinutes} 分钟核对一次。A 仍在检查时出现 B，B 会立即加入发送队列。</p>
              <p className="cms-relay-hint">来源文案变动时更新目标原帖。关闭网页或重启会保留计时和进度，待确认的媒体不会重复发送。</p>
            </section>
          </div>

        </section>}
        {["private", "updates", "followup"].includes(view) && <section className="cms-settings-panel" aria-labelledby="telegram-chat-connection-title">
          <div><h2 id="telegram-chat-connection-title">聊天机器人连接</h2><p>私聊、品牌更新及自动跟进共用 @FreeBonus365ChatBot。</p>
            <span className={`cms-telegram-status${chatEnabled ? " cms-telegram-enabled" : ""}`}>{chatStatus}</span>
          </div>
          <div className="cms-settings-fields">
            <label>@FreeBonus365ChatBot Token（欢迎、关键词、私聊）
              <input type="password" autoComplete="new-password" spellCheck={false} maxLength={160} value={draft.chatBot.token}
                required={chatTokenRequired && !config.chatBot.hasToken}
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, token: event.target.value } })} />
              <small>{config.chatBot.hasToken ? "已保存聊天机器人的 Token。留空继续使用。" : "填写 BotFather 提供的 @FreeBonus365ChatBot Token。"}</small>
            </label>
          </div>
        </section>}
        {show("chatbot") && <section className="cms-settings-panel" aria-labelledby="telegram-welcome-title">
          <div>
            <h2 id="telegram-welcome-title">聊天机器人</h2>
            <p>管理加入欢迎、群组关键词回复和 1 对 1 私聊。只有加入欢迎或群组回复需要设置目标。</p>
            <span className={`cms-telegram-status${chatEnabled ? " cms-telegram-enabled" : ""}`}>{chatStatus}</span>
          </div>
          <div className="cms-settings-fields">
            <label>@FreeBonus365ChatBot Token（欢迎、关键词、私聊）
              <input type="password" autoComplete="new-password" spellCheck={false} maxLength={160} value={draft.chatBot.token}
                required={chatTokenRequired && !config.chatBot.hasToken}
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, token: event.target.value } })} />
              <small>{config.chatBot.hasToken ? "已保存聊天机器人的 Token。留空继续使用。" : "填写 BotFather 提供的 @FreeBonus365ChatBot Token。"}</small>
            </label>
            <label>加入欢迎与群组回复目标
              <input type="text" autoComplete="off" spellCheck={false} placeholder="https://t.me/groupname" maxLength={80}
                required={targetRequired} value={draft.welcome.chatId}
                onChange={event => setDraft({ ...draft, welcome: { ...draft.welcome, chatId: event.target.value } })} />
              <small>填写公开链接、@用户名或负数 Chat ID，并将机器人设为目标管理员。</small>
              <small>开启私聊且关闭群组关键词回复时，加入欢迎也支持频道。</small>
              <small>启用聊天机器人前，请停用它在其他服务的 Webhook 或轮询。</small>
            </label>
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.welcome.enabled}
                onChange={event => setDraft({ ...draft, welcome: { ...draft.welcome, enabled: event.target.checked } })} />
              启用入群欢迎
            </label>
            <label>欢迎消息文案
              <textarea rows={4} maxLength={messageLimit} required={draft.welcome.enabled} value={draft.welcome.message}
                placeholder="欢迎 {name} 加入 {group}！"
                onChange={event => setDraft({ ...draft, welcome: { ...draft.welcome, message: event.target.value } })} />
              <small>纯文本。{"{name}"} 会替换为成员名称，{"{group}"} 会替换为群组名称。</small>
              <small>开启私聊后，先给机器人发过消息的用户加入时会收到私聊欢迎。其他群组新成员会看到 Start 链接。</small>
              <small>{draft.welcome.message.length} / {messageLimit}</small>
            </label>
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.chatBot.keywordEnabled}
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, keywordEnabled: event.target.checked } })} />
              启用群组关键词回复
            </label>
            <small>未命中自定义规则时，自动搜索网页 All 中已上架的品牌。输入至少 2 个字符，支持部分品牌名称或标识，不区分大小写。</small>
            <dl className="cms-telegram-counts" aria-label="聊天机器人运行记录">
              <div><dt>已发送欢迎消息</dt><dd>{config.welcome.sent}</dd></div>
              <div><dt>已发送群组关键词回复</dt><dd>{config.chatBot.keywordReplies}</dd></div>
              <div><dt>最近检查（MYT）</dt><dd>{config.welcome.lastPolledAt === null ? "尚未检查" : pollTimeFormat.format(config.welcome.lastPolledAt)}</dd></div>
            </dl>
            {config.welcome.lastError && <p className="cms-telegram-last-error">最近聊天机器人异常 · {config.welcome.lastError}</p>}
          </div>
        </section>}
        {show("private") && <section className="cms-settings-panel" aria-labelledby="telegram-private-title">
          <div>
            <h2 id="telegram-private-title">1 对 1 私聊</h2>
            <p>新顾客点击 Start 后，按键会显示在聊天底部，直接点击即可获得回复。已有聊天发送 /start 或 /menu 刷新一次即可。私聊沿用“关键词回复”中的规则，也支持输入部分品牌名称搜索网页 All 的已上架品牌，可独立于群组关键词回复开启。</p>
          </div>
          <div className="cms-settings-fields">
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.chatBot.privateEnabled}
                onChange={event => setDraft({ ...draft, chatBot: {
                  ...draft.chatBot, privateEnabled: event.target.checked,
                  followup: { ...draft.chatBot.followup, enabled: event.target.checked && draft.chatBot.followup.enabled },
                  updates: { enabled: event.target.checked && draft.chatBot.updates.enabled },
                } })} />
              启用 1 对 1 私聊
            </label>
            <label>私聊 Start 问候语
              <textarea rows={4} maxLength={messageLimit} value={draft.chatBot.privateStartMessage}
                placeholder="留空使用默认问候语"
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, privateStartMessage: event.target.value } })} />
              <small>用户点击 Start 或发送 /start 后收到这段问候语。留空使用默认文案。</small>
              <small>{draft.chatBot.privateStartMessage.length} / {messageLimit}</small>
            </label>
            <div className="cms-telegram-start">
              <a href={privateStartUrl} target="_blank" rel="noopener noreferrer">{privateStartUrl}</a>
              <p>可将此 Start 链接放入频道的欢迎消息，让首次接触机器人的订阅者主动开始私聊。</p>
            </div>
            <dl className="cms-telegram-counts" aria-label="私聊运行记录">
              <div><dt>已发送私聊回复</dt><dd>{config.chatBot.privateReplies}</dd></div>
            </dl>
          </div>
        </section>}
        {show("updates") && <section className="cms-settings-panel" aria-labelledby="telegram-private-updates-title">
          <div>
            <h2 id="telegram-private-updates-title">私聊品牌更新通知</h2>
            <p>网页 Update / New 品牌上线时，由 @FreeBonus365ChatBot 自动私聊通知已主动开启机器人的顾客。</p>
            <span className={`cms-telegram-status${config.chatBot.privateEnabled && config.chatBot.updates?.enabled ? " cms-telegram-enabled" : ""}`}>
              {config.chatBot.updates?.enabled ? (config.chatBot.privateEnabled ? "已启用" : "私聊已停用") : "已停用"}
            </span>
          </div>
          <div className="cms-settings-fields">
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.chatBot.updates.enabled} disabled={!draft.chatBot.privateEnabled}
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, updates: { enabled: event.target.checked } } })} />
              启用私聊品牌更新通知
            </label>
            {!draft.chatBot.privateEnabled && <small>需先在“1 对 1 私聊”中开启私聊。</small>}
            <small>通知沿用“品牌通知”中的文案，附带品牌图片、介绍及品牌名称、🌐 Visit website、🚀 Join Now 按钮。</small>
            <small>仅发送启用后新上线的 Update / New，不补发历史通知。顾客需先主动开始私聊，可发送 /stop 停止自动通知，/start 重新开启。</small>
            <dl className="cms-telegram-counts" aria-label="私聊品牌通知发送记录">
              {Object.entries({ pending: "待发送", sending: "发送中", sent: "已发送", failed: "发送失败", unknown: "待确认", cancelled: "已取消" }).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{config.chatBot.updates?.counts[key as keyof UpdatesStatus["counts"]] ?? 0}</dd></div>)}
            </dl>
            {config.chatBot.updates?.lastError && <p className="cms-telegram-last-error">最近私聊品牌通知异常 · {config.chatBot.updates.lastError}</p>}
          </div>
        </section>}
        {show("followup") && <section className="cms-settings-panel cms-telegram-followup" aria-labelledby="telegram-followup-title">
          <div>
            <h2 id="telegram-followup-title">未识别消息自动跟进</h2>
            <p>根据本系统记录的机器人私聊消息判断。顾客消息未匹配关键字时，等待 1 小时后自动发送跟进文案。</p>
            <span className={`cms-telegram-status${config.chatBot.privateEnabled && config.chatBot.followup?.enabled ? " cms-telegram-enabled" : ""}`}>
              {config.chatBot.followup?.enabled ? (config.chatBot.privateEnabled ? "已启用" : "私聊已停用") : "已停用"}
            </span>
          </div>
          <div className="cms-settings-fields">
            <label className="cms-telegram-switch">
              <input type="checkbox" role="switch" checked={draft.chatBot.followup.enabled}
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, followup: { ...draft.chatBot.followup, enabled: event.target.checked } } })} />
              启用未识别消息自动跟进
            </label>
            {!draft.chatBot.privateEnabled && <small className="cms-telegram-followup-note">需先在“1 对 1 私聊”中开启私聊。</small>}
            <div className="cms-telegram-followup-delay"><strong>等待时间</strong><span>最后一条未识别消息后 1 小时</span></div>
            <label>自动跟进文案
              <textarea rows={4} maxLength={messageLimit} required={draft.chatBot.followup.enabled}
                value={draft.chatBot.followup.message} placeholder="例如：您好，还有什么可以帮您的吗？您也可以输入 /menu 查看选项。"
                onChange={event => setDraft({ ...draft, chatBot: { ...draft.chatBot, followup: { ...draft.chatBot.followup, message: event.target.value } } })} />
              <small>{draft.chatBot.followup.message.length} / {messageLimit} · 纯文字回复</small>
            </label>
            <div className="cms-telegram-followup-note">
              <p>顾客再发未识别消息会重新计算 1 小时；机器人已回复则取消待发跟进。每条最后未识别消息只跟进一次，不会每小时重复发送。</p>
              <p>启用跟进、更改跟进文案、切换私聊或更换聊天机器人后，仅处理新收到的消息，原有待发跟进会取消。</p>
              <p>顾客可发送 /stop 暂停自动跟进，发送 /start 重新开启。</p>
            </div>
            <dl className="cms-telegram-counts" aria-label="各私聊当前跟进状态">
              {Object.entries(followupLabels).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{config.chatBot.followup?.counts[key as keyof FollowupStatus["counts"]] ?? 0}</dd></div>)}
            </dl>
            {config.chatBot.followup?.lastError && <p className="cms-telegram-last-error">最近跟进异常 · {config.chatBot.followup.lastError}</p>}
          </div>
        </section>}
        <div className="cms-settings-fields">
          {feedback}
          <div className="cms-settings-save">
            <span>{view === "relay" ? "来源勾选变更请在下方点击「保存来源频道」。" : "保存时会验证已启用的机器人和发送目标。"}</span>
            <div className="cms-telegram-delivery">
              <button className="cms-secondary" type="button" disabled={refreshing} onClick={refreshStatus}>
                {refreshing && <LoaderCircle size={15} className="cms-spin" />}{refreshing ? "正在刷新…" : "刷新运行状态"}
              </button>
              <button className="cms-primary" type="submit" disabled={refreshing}>{saving ? <LoaderCircle size={17} className="cms-spin" /> : <Check size={17} />}{saving ? "正在保存…" : view === "all" ? "保存 Telegram 设置" : view === "relay" ? "保存转发设置" : "保存当前设置"}</button>
            </div>
          </div>
        </div>
      </>}
    </fieldset>
  </form>
    {show("relay") && <div className="cms-settings-form cms-relay-sources">
      <TelegramPersonalAccount request={request} signInPath={signInPath} />
      {!loading && config && <div className="cms-settings-panel cms-relay-panel">
        <section className="cms-relay-card" aria-labelledby="relay-delivery-title">
          <div className="cms-relay-card-heading">
            <h3 id="relay-delivery-title">转发概况</h3>
            <span>最近检查（MYT） · {config.relay.lastPolledAt === null ? "尚未检查" : pollTimeFormat.format(config.relay.lastPolledAt)}</span>
          </div>
          <dl className="cms-relay-metrics" aria-label="群图片转发记录">
            <div><dt>已发送</dt><dd>{config.relay.counts.sent}</dd></div>
            <div><dt>待发送</dt><dd>{config.relay.counts.pending}</dd></div>
            <div className={config.relay.counts.unknown > 0 ? "is-warning" : ""}><dt>待确认</dt><dd>{config.relay.counts.unknown}</dd></div>
            <div className={config.relay.counts.failed > 0 ? "is-error" : ""}><dt>发送失败</dt><dd>{config.relay.counts.failed}</dd></div>
          </dl>
          <dl className="cms-relay-inline-stats" aria-label="其他转发记录">
            <div><dt>发送中</dt><dd>{config.relay.counts.sending}</dd></div>
            <div><dt>已跳过</dt><dd>{config.relay.counts.skipped}</dd></div>
            <div><dt>已取消</dt><dd>{config.relay.counts.cancelled}</dd></div>
          </dl>
          {config.relay.lastError && <div className="cms-relay-notice" role="status">
            <strong>最近转发异常</strong><p>{config.relay.lastError}</p>
          </div>}
        </section>

        <section className="cms-relay-card" aria-label="文案一致性观察">
          <div className="cms-relay-card-heading">
            <h3>文案一致性观察 · {config.relay.enabled && config.relay.captionWatchEnabled ? "已启用" : "已暂停"}</h3>
            <span>状态每 30 秒自动刷新</span>
          </div>
          <dl className="cms-relay-metrics" aria-label="各条文案检查进度">
            <div><dt>独立观察中</dt><dd>{captionWatch?.cycle?.active ?? 0}</dd></div>
            <div><dt>核对通过次数</dt><dd>{captionWatch?.cycle?.verifiedChecks ?? 0}</dd></div>
            <div className={(captionWatch?.cycle?.expiredUnverified ?? 0) > 0 ? "is-warning" : ""}><dt>到期仍未核实</dt><dd>{captionWatch?.cycle?.expiredUnverified ?? 0}</dd></div>
            <div className={(captionWatch?.mismatch ?? 0) > 0 ? "is-error" : ""}><dt>发现不一致</dt><dd>{captionWatch?.mismatch ?? 0}</dd></div>
          </dl>
          <dl className="cms-relay-schedule">
            <div><dt>当前检查</dt><dd>{captionWatch?.cycle?.currentStartedAt ? captionWatch.cycle.currentState === "checking" ? "正在核对" : "等待核实" : "等待下次检查"}</dd></div>
            <div><dt>下个观察到期（MYT）</dt><dd>{captionWatch?.cycle?.nextExpiryAt ? pollTimeFormat.format(captionWatch.cycle.nextExpiryAt) : "暂无观察中窗口"}</dd></div>
            <div><dt>文案最近检查（MYT）</dt><dd>{captionWatch?.lastCheckedAt ? pollTimeFormat.format(captionWatch.lastCheckedAt) : "尚未检查"}</dd></div>
            <div><dt>文案下次检查（MYT）</dt><dd>{captionWatch?.nextCheckAt ? pollTimeFormat.format(captionWatch.nextCheckAt) : "等待安排"}</dd></div>
          </dl>
          {captionWatch?.lastError && <div className="cms-relay-notice" role="status"><strong>文案检查提示</strong><p>{captionWatch.lastError}</p></div>}
          <details className="cms-relay-disclosure">
            <summary><strong>查看详细检查记录</strong><span>队列、来源依据与观察结果</span></summary>
            <div className="cms-relay-disclosure-body">
              <dl className="cms-relay-detail-stats">
                <div><dt>已结束观察</dt><dd>{captionWatch?.cycle?.completed ?? 0}</dd></div>
                <div><dt>已有更新版本</dt><dd>{captionWatch?.cycle?.superseded ?? 0}</dd></div>
                <div><dt>已到检查时间</dt><dd>{captionWatch?.cycle?.due ?? 0}</dd></div>
                <div><dt>检查延后超过1分钟</dt><dd>{captionWatch?.cycle?.overdue ?? 0}</dd></div>
                <div><dt>观察中</dt><dd>{captionWatch?.watched ?? 0}</dd></div>
                <div><dt>待检查</dt><dd>{captionWatch?.pending ?? 0}</dd></div>
                <div><dt>检查中</dt><dd>{captionWatch?.checking ?? 0}</dd></div>
                <div><dt>上次核对一致</dt><dd>{captionWatch?.consistent ?? 0}</dd></div>
                <div><dt>等待核实</dt><dd>{captionWatch?.waiting ?? 0}</dd></div>
                <div><dt>当前检查开始（MYT）</dt><dd>{captionWatch?.cycle?.currentStartedAt ? pollTimeFormat.format(captionWatch.cycle.currentStartedAt) : "尚未开始"}</dd></div>
                <div className="cms-relay-wide"><dt>当前来源依据</dt><dd>{captionWatch?.cycle?.sourceEvidence === "source_read" ? "重新读取来源原文" : captionWatch?.cycle?.sourceEvidence === "bot_updates" ? "机器人已收到的编辑更新" : "等待核实"}</dd></div>
              </dl>
              <p className="cms-relay-hint">各条文案分别安排检查，等待核实的一条不会阻止其他文案继续。观察时间结束仅表示本条计时结束，不代表所有检查都通过；一致、不一致及等待核实会分别保留。</p>
            </div>
          </details>
          <p className="cms-relay-hint">Telegram 限流、连接中断或权限不足时，后台会显示核对延后的原因和下次检查时间。</p>
        </section>

        <details className="cms-relay-card cms-relay-disclosure cms-relay-rules">
          <summary><strong>转发规则与权限说明</strong><span>内容处理、固定入口与每日去重</span></summary>
          <div className="cms-relay-disclosure-body cms-relay-rule-copy">
            <section>
              <h3>内容与文案</h3>
              <p>同一则 Telegram 相册中的多张照片或视频共用一段文案时，系统会按来源顺序整组发送。单独发布的媒体分别发送。来源先发媒体、之后才补文案时，会在后续检查发现后转发；已转发的来源再编辑文案，会更新目标原贴。纯文字及禁止转发的内容会跳过。</p>
              <p>保留原文换行、文字格式和自定义 Emoji 资料；正文链接改为本站，按钮统一为以下三项。来源的新文案版本会排队更新目标原贴，并回读核对文字、格式、表情及按钮。</p>
              <ul className="cms-relay-links">
                <li><strong>Visit website</strong><a href="https://365freebonus.com/" target="_blank" rel="noopener noreferrer">https://365freebonus.com/</a></li>
                <li><strong>365 Free Bonus Official</strong><a href="https://t.me/join365freebonus" target="_blank" rel="noopener noreferrer">https://t.me/join365freebonus</a></li>
                <li><strong>NEED HELP?</strong><a href="https://t.me/FreeBonus365ChatBot" target="_blank" rel="noopener noreferrer">https://t.me/FreeBonus365ChatBot</a></li>
              </ul>
            </section>
            <section>
              <h3>来源与账号权限</h3>
              <p>仅从已勾选并保存且仍在列表内的来源频道读取新媒体。个人账号自己发出的消息、目标频道中的消息都会跳过。</p>
              <p>个人账号需要能读取来源频道。通过个人账号更新目标帖子时，账号需要目标频道的编辑权限，使用自定义 Emoji 还需 Premium。无法确认权限、原媒体或编辑结果时，会显示等待核实。</p>
              <p>个人账号会轮询已追踪的媒体，检测后补或修改的文案。已转发的来源持续保留观察；尚未转发的候选媒体每个来源保留最近 512 条、所有来源合计最多 4,096 条。未被追踪的历史媒体不会自动补发；Telegram 限流或队列忙碌时会延后检查。</p>
            </section>
            <section>
              <h3>每日去重与计时</h3>
              <p>按马来西亚日期（UTC+8）每天 00:00 重新计算媒体去重：同一天相同图片身份或内容会跳过，第二天新收到相同媒体可以再转发。文案相同不会单独去重，不同媒体仍可分别发送；整则消息或相册都没有文案时，系统等来源补上文案后再按当天的规则检查。</p>
              <p>当天记录在重新开启和重启后保留，历史消息不会在午夜自动重发；跨午夜仍在发送或结果未确认的请求会保留防重保护。系统会限速，并忽略自己的消息和目标群消息。观察结束不会改变下一条文案的发送时间。</p>
            </section>
          </div>
        </details>
      </div>}
    </div>}
    {view === "all" && <><TelegramJoinGate request={request} signInPath={signInPath} /><TelegramKeywordRules request={request} signInPath={signInPath} /></>}</>;
}
