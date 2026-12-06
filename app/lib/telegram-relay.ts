import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getSqlite } from "./sqlite";
import { telegramRequest, telegramRelayAlbumRequest, relayAlbumUsesDocuments } from "./telegram-bot";
import { inspectRelayDelivery, isGeneratedGameTipsCaption, normalizeRelayCaptionEntities, prepareRelayMessage, relayKeyboard, type RelayCaptionEntity } from "./telegram-relay-content";
import { relayMediaIdentity, relayMediaMaxBytes } from "./telegram-relay-media";
import { relayCaptionWatchStatus, safeCaptionWatchReason, captionWatchReasonMessage } from "./telegram-caption-watch-status";
import { captionWatchFocus, completeCaptionWatchFocus, deferCaptionWatchFocus, isCaptionWatchFocusCurrent,
  registerCaptionWatchWindow } from "./telegram-caption-watch-cycle";

type DecryptToken = (ciphertext: string) => string;
type RelaySettings = { relay_enabled: number; relay_chat_id: string; relay_started_at: number; relay_revision: string; token_ciphertext: string;
  relay_caption_watch_enabled: number; relay_caption_watch_interval_seconds: number; relay_caption_serial_enabled: number };
type RelayState = {
  revision: string; bot_id: number; next_offset: number; last_polled_at: number; next_poll_at: number;
  poll_lease_id: string; poll_lease_until: number; send_lease_id: string; send_lease_until: number; next_send_at: number;
  caption_lease_id: string; caption_lease_until: number; next_caption_at: number;
  target_chat_id: number; target_verified_at: number; ready_until: number; skipped_count: number; last_error: string;
  bot_updates_drained_at: number; bot_updates_gap: number;
};
type PollClaim = { settings: RelaySettings; botId: number; leaseId: string };
type RelayJob = {
  id: number; status: string; source_chat_id: number; source_message_id: number; media_group_id: string; fingerprint: string;
  revision: string; media_kind: "photo" | "animation" | "video"; file_id: string; file_unique_id: string; caption: string;
  has_spoiler: number; attempts: number; lease_id: string; lease_until: number;
  origin: string; account_generation: string; source_selected_at: number; queued_at: number; media_bytes: Uint8Array | null;
  content_hash: string; visual_hash: string; media_prepared: number; mime_type: string; caption_entities: string;
  message_id: number | null; sent_at: number | null; last_error: string;
  caption_edit_attempted_at: number; caption_edit_outcome: string; caption_edit_recheck_count: number;
  caption_metadata_recovery_count: number;
  source_version: number; source_content_hash: string;
  caption_watch_checked_at: number; caption_watch_next_at: number; caption_watch_outcome: string;
  caption_watch_last_error: string; caption_watch_edit_attempted_at: number; caption_watch_source_version: number;
};
type SendClaim = { settings: RelaySettings; targetChatId: number; job: RelayJob };
type CaptionEditClaim = SendClaim;
type DispatchJob = RelayJob & { album_source_ids: string; byte_length: number; next_attempt_at: number };
type DispatchClaim = Omit<SendClaim, "job"> & { job: DispatchJob };
const dispatchColumns = `id,status,source_chat_id,source_message_id,media_group_id,fingerprint,revision,media_kind,
  file_id,file_unique_id,caption,has_spoiler,attempts,lease_id,lease_until,origin,account_generation,source_selected_at,
  queued_at,NULL AS media_bytes,content_hash,visual_hash,media_prepared,mime_type,caption_entities,message_id,sent_at,
  last_error,caption_edit_attempted_at,caption_edit_outcome,caption_edit_recheck_count,caption_metadata_recovery_count,
  source_version,source_content_hash,caption_watch_checked_at,caption_watch_next_at,caption_watch_outcome,
  caption_watch_last_error,caption_watch_edit_attempted_at,caption_watch_source_version,album_source_ids,next_attempt_at,
  COALESCE(length(media_bytes),0) AS byte_length`;
const LEASE_MS = 60_000;
const VERIFY_MS = 60_000;
const TRANSIENT_VERIFY_RETRY_MS = 10_000;
const WORKER_TICK_MS = 1000;
const TARGET_CHECK_MS = 50_000;
const SEND_MS = 3_000;
const MAX_ATTEMPTS = 5;
const STAGED_ALBUM = Number.MAX_SAFE_INTEGER;
const ALBUM_LEASE_MS = 180_000;
const MAX_ALBUM_BYTES = 10 * 50 * 1024 * 1024;
const ALBUM_ERROR = "相册成员、格式或文案无法完整发送，已停止转发此相册。";
const QUEUE_MAX_BYTES = 64 * 1024 * 1024;
const UNCERTAIN = "Telegram 未确认图片转发的发送结果，已停止自动重试以避免重复。";
const TOKEN_ERROR = "无法使用品牌机器人凭据，请重新填写 @FreeBonus365Bot 的 Token。";
const TARGET_ERROR = "请将 @FreeBonus365Bot 加入目标群或频道，并允许它发送照片、视频和 GIF；目标频道需要发布消息权限。";
const TARGET_CHANGED_ERROR = "目标群或频道身份已改变，请在后台核对目标并重新关闭／开启转发。";
const TEMP_ERROR = "暂时无法验证图片转发连接，稍后自动检查。";
const CAPTION_LIMIT_ERROR = "原文超过当前媒体文案长度限制，已停止发送，避免截断文案或 Emoji。";
const CAPTION_DATA_ERROR = "转发文案格式资料异常，已停止发送，避免改变文案或 Emoji。";
const LEGACY_CAPTION_ERROR = "旧转发记录未保存原始 Emoji 和格式，已停止发送以避免表情变样。之后的新消息会保留原始格式资料。";
const CUSTOM_EMOJI_ERROR = "Telegram 拒绝发送含自定义 Emoji 的消息。请检查机器人的自定义 Emoji 使用权限及原消息格式；不会改成普通 Emoji 重发。";
const CUSTOM_EMOJI_CHANGED_ERROR = "Telegram 未保留部分原始自定义 Emoji，请检查机器人的自定义 Emoji 使用权限。该消息不会自动重发。";
const CAPTION_CHANGED_ERROR = "Telegram 返回的文案与提交原文不一致，请检查原消息格式。该消息不会自动重发。";
const CUSTOM_EMOJI_DROPPED_ERROR = "原始自定义 Emoji 资料未能完整保留，已停止发送，避免表情变样。";
const CAPTION_LINKS_CHANGED_ERROR = "Telegram 返回的文案链接与本站入口不一致，将尝试补正原消息；不会重复发送媒体。";
const CAPTION_BUTTONS_CHANGED_ERROR = "Telegram 返回的按钮与固定入口不一致，将尝试补正原消息；不会重复发送媒体。";
const CAPTION_REPLY_TARGET_ERROR = "Telegram 返回的消息目标未能确认，已停止自动补正；该消息不会重复发送。";
const CAPTION_EDIT_REJECTED_ERROR = "Telegram 拒绝补正文案或按钮，请检查机器人权限及原消息格式；不会重复发送媒体。";
const CAPTION_EDIT_UNCERTAIN_ERROR = "Telegram 未确认文案补正结果，已停止自动重试；不会重复发送媒体。";
const CAPTION_EDIT_INVALID_ERROR = "原消息身份、设置或来源已改变，已停止自动补正文案；不会重复发送媒体。";
const CAPTION_UNSAFE_LINKS_ERROR = "保存的转发文案仍含未替换链接，已停止发送或编辑，避免保留外部入口。";
const ACCOUNT_CAPTION_UNAVAILABLE_ERROR = "个人账号备用补正当前不可用，请检查本人账号连接和编辑权限；原媒体不会重复发送。";
const ACCOUNT_CAPTION_REJECTED_ERROR = "个人账号未能补正原始自定义 Emoji，请检查本人账号权限；不会重新发送媒体。";
const ACCOUNT_CAPTION_UNCERTAIN_ERROR = "个人账号备用补正结果未能确认，已停止自动重试；不会重新发送媒体。";
const REPAIRABLE_CAPTION_ERRORS = [CAPTION_CHANGED_ERROR, CUSTOM_EMOJI_CHANGED_ERROR, CAPTION_LINKS_CHANGED_ERROR, CAPTION_BUTTONS_CHANGED_ERROR];
const CAPTION_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const SOURCE_CAPTION_ERROR = "来源文案更新未能完整验证，已停止编辑原贴，避免改变文案、Emoji 或格式；媒体不会重复发送。";
const GAME_TIPS_RELAY_SKIP = "网站生成的 Game Tips 仅按定时任务选定的频道发布，已取消自动转发。";

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function settings(db: DatabaseSync): RelaySettings | undefined {
  return db.prepare(`SELECT relay_enabled, relay_chat_id, relay_started_at, relay_revision, token_ciphertext,
    relay_caption_watch_enabled,relay_caption_watch_interval_seconds,relay_caption_serial_enabled
    FROM telegram_promotion_settings WHERE id='primary'`).get() as RelaySettings | undefined;
}
function enabled(value: RelaySettings | undefined): value is RelaySettings {
  return value?.relay_enabled === 1 && Boolean(value.relay_chat_id) && value.relay_started_at > 0
    && Boolean(value.relay_revision) && Boolean(value.token_ciphertext);
}
function botId(token: string): number {
  const id = Number(token.split(":", 1)[0]);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}
function state(db: DatabaseSync): RelayState {
  db.prepare("INSERT OR IGNORE INTO telegram_relay_state(id) VALUES('primary')").run();
  return db.prepare("SELECT * FROM telegram_relay_state WHERE id='primary'").get() as RelayState;
}
/** Invalidates queued work but keeps a global in-flight send lease until it settles. */
export function cancelRelayPending(db: DatabaseSync, now = Date.now()) {
  const inFlight = db.prepare("SELECT id,origin,media_kind,file_unique_id FROM telegram_relay_outbox WHERE status='sending'").all() as MediaReference[];
  for (const job of inFlight) retainMediaDay(db, job.id, relayDayKey(now), jobMediaKeys(db, job));
  db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',lease_id='',lease_until=0,media_bytes=NULL
    WHERE status='pending'`).run();
  // A request already handed to Telegram may still succeed after settings
  // change. Retain its media identity instead of making it eligible again.
  db.prepare(`UPDATE telegram_relay_outbox SET status='unknown',last_error=?,lease_id='',lease_until=0,media_bytes=NULL
    WHERE status='sending'`).run(UNCERTAIN);
}

/** Kuala Lumpur has a fixed UTC+8 day boundary and no daylight-saving changes. */
export function relayDayKey(at: number): string {
  if (!Number.isSafeInteger(at) || at < 0) throw new RangeError("Invalid relay day timestamp.");
  return new Date(at + 8 * 60 * 60_000).toISOString().slice(0, 10);
}
/** Media identities are independent of captions and sources, within one MYT day. */
function mediaOwner(db: DatabaseSync, dayKey: string, keys: string[], exceptId = 0): number {
  for (const key of keys) {
    const existing = db.prepare(`SELECT k.outbox_id,o.status FROM telegram_relay_media_keys k
      JOIN telegram_relay_outbox o ON o.id=k.outbox_id WHERE k.day_key=? AND k.media_key=?`).get(dayKey, key) as { outbox_id: number; status: string } | undefined;
    if (!existing) continue;
    if (["failed", "cancelled"].includes(existing.status)) {
      db.prepare("DELETE FROM telegram_relay_media_keys WHERE day_key=? AND media_key=?").run(dayKey, key);
    } else if (existing.outbox_id !== exceptId) return existing.outbox_id;
  }
  return 0;
}
function registerMedia(db: DatabaseSync, id: number, dayKey: string, keys: string[]): boolean {
  const duplicate = mediaOwner(db, dayKey, keys, id);
  const owner = duplicate || id;
  for (const key of keys) db.prepare("INSERT OR IGNORE INTO telegram_relay_media_keys(day_key,media_key,outbox_id) VALUES(?,?,?)")
    .run(dayKey, key, owner);
  if (!duplicate) return true;
  db.prepare("UPDATE telegram_relay_outbox SET status='cancelled',media_bytes=NULL,lease_id='',lease_until=0,last_error='' WHERE id=?").run(id);
  db.prepare("UPDATE telegram_relay_state SET skipped_count=skipped_count+1 WHERE id='primary'").run();
  return false;
}
function identityKeys(kind: string, contentHash: string, visualHash: string) {
  return [contentHash ? `content:${kind}:${contentHash}` : "", visualHash ? `visual:${kind}:${visualHash}` : ""].filter(Boolean);
}
/** Include all previously learned aliases when a prepared job crosses midnight. */
type MediaReference = Pick<RelayJob, "id" | "origin" | "media_kind" | "file_unique_id">;
function jobMediaKeys(db: DatabaseSync, job: MediaReference): string[] {
  const stored = db.prepare("SELECT DISTINCT media_key FROM telegram_relay_media_keys WHERE outbox_id=?").all(job.id) as { media_key: string }[];
  const latest = db.prepare("SELECT content_hash,visual_hash FROM telegram_relay_outbox WHERE id=?").get(job.id) as { content_hash: string; visual_hash: string };
  return [...new Set([`${job.origin === "account" ? "account" : "file"}:${job.media_kind}:${job.file_unique_id}`,
    ...identityKeys(job.media_kind, latest.content_hash, latest.visual_hash), ...stored.map(row => row.media_key)])];
}
/** Preserve a completed or uncertain request without cancelling an existing post. */
function retainMediaDay(db: DatabaseSync, id: number, dayKey: string, keys: string[]) {
  const cancelled = new Set<number>();
  for (const key of keys) {
    const owner = db.prepare(`SELECT k.outbox_id,o.status FROM telegram_relay_media_keys k
      LEFT JOIN telegram_relay_outbox o ON o.id=k.outbox_id WHERE k.day_key=? AND k.media_key=?`)
      .get(dayKey, key) as { outbox_id: number; status: string | null } | undefined;
    if (owner && owner.outbox_id !== id && owner.status === "pending") {
      db.prepare("UPDATE telegram_relay_outbox SET status='cancelled',media_bytes=NULL,lease_id='',lease_until=0,last_error='' WHERE id=? AND status='pending'")
        .run(owner.outbox_id);
      cancelled.add(owner.outbox_id);
      // This pending copy may have learned additional aliases for the same
      // media. Keep all of its current-day evidence with the confirmed owner.
      db.prepare("UPDATE telegram_relay_media_keys SET outbox_id=? WHERE day_key=? AND outbox_id=?")
        .run(id, dayKey, owner.outbox_id);
    }
    if (owner && owner.outbox_id !== id && (owner.status === "pending" || owner.status === "failed" || owner.status === "cancelled")) {
      db.prepare("UPDATE telegram_relay_media_keys SET outbox_id=? WHERE day_key=? AND media_key=? AND outbox_id=?")
        .run(id, dayKey, key, owner.outbox_id);
    } else db.prepare("INSERT OR IGNORE INTO telegram_relay_media_keys(day_key,media_key,outbox_id) VALUES(?,?,?)").run(dayKey, key, id);
  }
  if (cancelled.size) db.prepare("UPDATE telegram_relay_state SET skipped_count=skipped_count+? WHERE id='primary'").run(cancelled.size);
}
function accountAllowed(db: DatabaseSync, sourceChatId: number, generation: string, selectedAt: number): boolean {
  if (!generation || !Number.isSafeInteger(selectedAt) || selectedAt <= 0 || !Number.isSafeInteger(sourceChatId) || sourceChatId >= 0) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telegram_personal_account'").get()) return false;
  return Boolean(db.prepare(`SELECT 1 FROM telegram_personal_account a JOIN telegram_personal_sources s
    WHERE a.id='primary' AND a.stage='connected' AND a.session_ciphertext<>'' AND a.generation=? AND s.chat_id=? AND s.selected=1 AND s.joined=1 AND s.blocked=0 AND s.selected_at=?`)
    .get(generation, sourceChatId, selectedAt));
}

function sourceAllowed(db: DatabaseSync, job: RelayJob): boolean {
  return job.origin === "account" && job.queued_at >= job.source_selected_at
    && accountAllowed(db, job.source_chat_id, job.account_generation, job.source_selected_at);
}

export type RelaySourceCaptionInput = {
  sourceChatId: number; sourceMessageId: number; sourceDate: number; mediaKind: "photo" | "animation" | "video";
  sourceMediaId: string; caption: string; captionEntities: unknown; expectedCustomEmojiCount?: number;
  origin: "account"; accountGeneration: string; sourceSelectedAt: number; relayRevision: string;
};
/** Observe a known source without creating another media delivery. False means retry/no existing job. */
export function observeRelaySourceCaption(input: RelaySourceCaptionInput): boolean {
  const db = getSqlite();
  return transaction(db, () => recordSourceCaption(db, input));
}
function recordSourceCaption(db: DatabaseSync, input: RelaySourceCaptionInput): boolean {
  const current = settings(db), runtime = state(db);
  if (input.origin !== "account" || !enabled(current) || current.relay_revision !== input.relayRevision || runtime.revision !== input.relayRevision
    || runtime.target_chat_id >= 0 || input.sourceChatId === runtime.target_chat_id
    || !accountAllowed(db, input.sourceChatId, input.accountGeneration, input.sourceSelectedAt)) return false;
  const known = db.prepare("SELECT * FROM telegram_relay_outbox WHERE source_chat_id=? AND source_message_id=?")
    .get(input.sourceChatId, input.sourceMessageId) as RelayJob | undefined;
  if (!known) return false;
  const sourceId = createHash("sha256").update(input.sourceMediaId).digest("hex");
  if (known.revision !== input.relayRevision || known.origin !== "account" || known.account_generation !== input.accountGeneration
    || input.sourceSelectedAt > known.queued_at || !Number.isSafeInteger(input.sourceDate)
    || input.sourceDate < Math.floor(Math.max(current.relay_started_at, input.sourceSelectedAt) / 1000)) return true;
  if (known.source_selected_at !== input.sourceSelectedAt) {
    // A live account refetch can authenticate a historical *sent* post for future
    // caption updates. Never revive old pending media or a previous selection.
    if (known.source_selected_at !== 0 || known.status !== "sent" || known.media_kind !== input.mediaKind
      || known.file_unique_id !== sourceId || input.sourceDate * 1000 < input.sourceSelectedAt) return true;
    db.prepare("UPDATE telegram_relay_outbox SET source_selected_at=? WHERE id=? AND source_selected_at=0").run(input.sourceSelectedAt, known.id);
  }
  if (known.media_kind !== input.mediaKind || known.file_unique_id !== sourceId) {
    const changed = db.prepare("UPDATE telegram_relay_outbox SET source_version=source_version+1,source_content_hash='invalid:media_changed',last_error=?,caption_watch_checked_at=0,caption_watch_next_at=0,caption_watch_outcome='' WHERE id=? AND source_content_hash<>'invalid:media_changed'")
      .run(SOURCE_CAPTION_ERROR, known.id);
    db.prepare("UPDATE telegram_relay_source_edits SET status='superseded',outcome='source_invalid' WHERE outbox_id=? AND status IN ('pending','attempting')").run(known.id);
    if (changed.changes) registerCaptionWatchWindow(db, known.id, Date.now());
    return true;
  }
  const content = prepareRelayMessage({ chat: { id: input.sourceChatId, type: "channel" }, message_id: input.sourceMessageId,
    date: input.sourceDate, media_group_id: known.media_group_id || undefined, caption: input.caption, caption_entities: input.captionEntities,
    [input.mediaKind]: input.mediaKind === "photo" ? [{ file_id: sourceId, file_unique_id: sourceId, width: 1, height: 1 }]
      : { file_id: sourceId, file_unique_id: sourceId } },
    { botId: runtime.bot_id, targetChatId: runtime.target_chat_id, startedAt: current.relay_started_at, allowUncaptionedAlbumMember: Boolean(known.media_group_id) });
  const invalidContent = !content || content.captionTruncated || content.customEmojiLost
    || Number(input.expectedCustomEmojiCount || 0) > content.captionEntities.filter(entity => entity.type === "custom_emoji").length;
  const entities = JSON.stringify(content?.captionEntities || []);
  const hash = (invalidContent ? "invalid:" : "") + createHash("sha256")
    .update(JSON.stringify(invalidContent ? [input.caption, input.captionEntities] : [content!.caption, content!.captionEntities])).digest("hex");
  if (known.source_content_hash === hash || !invalidContent && !known.source_content_hash && known.caption === content!.caption && known.caption_entities === entities) return true;
  const version = known.source_version + 1, now = Date.now();
  if (invalidContent || !content) {
    db.prepare("UPDATE telegram_relay_outbox SET source_version=?,source_content_hash=?,last_error=?,caption_watch_checked_at=0,caption_watch_next_at=0,caption_watch_outcome='' WHERE id=?")
      .run(version, hash, SOURCE_CAPTION_ERROR, known.id);
    db.prepare("UPDATE telegram_relay_source_edits SET status='superseded',outcome='source_invalid' WHERE outbox_id=? AND status='pending'").run(known.id);
    registerCaptionWatchWindow(db, known.id, now);
    return true;
  }
  if (known.status === "pending") {
    db.prepare(`UPDATE telegram_relay_outbox SET caption=?,caption_entities=?,fingerprint=?,source_version=?,source_content_hash=?,last_error='',
      caption_watch_checked_at=0,caption_watch_next_at=0,caption_watch_outcome=''
      WHERE id=? AND status='pending'`).run(content.caption, entities, content.fingerprint, version, hash, known.id);
    return true;
  }
  if (!["sent", "sending", "unknown"].includes(known.status)) return true;
  if (known.status !== "unknown" && Number((db.prepare("SELECT COUNT(*) AS n FROM telegram_relay_source_edits WHERE status IN ('pending','attempting')").get() as { n: number }).n) >= 4096) return false;
  db.prepare("UPDATE telegram_relay_outbox SET source_version=?,source_content_hash=?,caption_watch_checked_at=0,caption_watch_next_at=0,caption_watch_outcome='' WHERE id=?").run(version, hash, known.id);
  if (known.status === "unknown") return true;
  // A queued prior revision can be coalesced. An actual attempted revision is immutable.
  db.prepare("UPDATE telegram_relay_source_edits SET status='superseded',outcome='superseded' WHERE outbox_id=? AND status='pending'").run(known.id);
  db.prepare(`INSERT INTO telegram_relay_source_edits(outbox_id,source_version,caption,caption_entities,baseline_caption,baseline_entities,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(known.id, version, content.caption, entities, known.caption, known.caption_entities, now);
  registerCaptionWatchWindow(db, known.id, now);
  // Keep bounded history without losing the source's durable last-observed hash/version.
  db.prepare(`DELETE FROM telegram_relay_source_edits WHERE outbox_id=? AND status NOT IN ('pending','attempting')
    AND id NOT IN (SELECT id FROM telegram_relay_source_edits WHERE outbox_id=? ORDER BY id DESC LIMIT 16)`).run(known.id, known.id);
  db.prepare(`DELETE FROM telegram_relay_source_edits WHERE status NOT IN ('pending','attempting') AND id NOT IN
    (SELECT id FROM telegram_relay_source_edits ORDER BY id DESC LIMIT 4096)`).run();
  return true;
}

type RelayAlbumScope = {
  sourceChatId: number; mediaGroupId: string; accountGeneration: string; sourceSelectedAt: number; relayRevision: string;
};
const albumScope = "source_chat_id=? AND media_group_id=? AND account_generation=? AND source_selected_at=? AND revision=? AND origin='account'";
function albumArgs(input: RelayAlbumScope) {
  return [input.sourceChatId, input.mediaGroupId, input.accountGeneration, input.sourceSelectedAt, input.relayRevision] as const;
}
function validAlbumIds(ids: readonly number[]) {
  return ids.length >= 2 && ids.length <= 10 && ids.every((id, index) => Number.isSafeInteger(id) && id > 0 && (!index || id > ids[index - 1]));
}
export function discardPersonalRelayAlbum(input: RelayAlbumScope) {
  if (!input.mediaGroupId) return;
  getSqlite().prepare(`UPDATE telegram_relay_outbox SET status='cancelled',media_bytes=NULL,last_error=? WHERE ${albumScope}
    AND status='pending' AND next_attempt_at=?`).run(ALBUM_ERROR, ...albumArgs(input), STAGED_ALBUM);
}
/** Only the source reader that has checked every member can release a staged album. */
export function finishPersonalRelayAlbum(input: RelayAlbumScope & { albumSourceMessageIds: readonly number[] }): boolean {
  if (!input.mediaGroupId || !validAlbumIds(input.albumSourceMessageIds)) return false;
  const db = getSqlite();
  return transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.relay_revision !== input.relayRevision ||
      !accountAllowed(db, input.sourceChatId, input.accountGeneration, input.sourceSelectedAt)) return false;
    const rows = db.prepare(`SELECT source_message_id,status,next_attempt_at,caption,source_content_hash,album_source_ids FROM telegram_relay_outbox
      WHERE ${albumScope} ORDER BY source_message_id`).all(...albumArgs(input)) as Pick<DispatchJob, "source_message_id" | "status" | "caption" | "source_content_hash" | "next_attempt_at" | "album_source_ids">[];
    const staged = rows.filter(row => row.status === "pending" && row.next_attempt_at === STAGED_ALBUM);
    if (!staged.length) return true;
    // Even if daily dedupe, deletion or a protected item removed only one attachment, do not publish a partial album.
    const expected = JSON.stringify(input.albumSourceMessageIds);
    const failed = rows.length !== input.albumSourceMessageIds.length || rows.some((row, i) =>
      row.source_message_id !== input.albumSourceMessageIds[i] || row.album_source_ids !== expected ||
      row.status !== "pending" || row.source_content_hash.startsWith("invalid:")) || !staged.some(row => row.caption.trim());
    const complete = db.prepare(`UPDATE telegram_relay_outbox SET status=?,next_attempt_at=?,last_error=?,
      media_bytes=CASE WHEN ? THEN NULL ELSE media_bytes END WHERE ${albumScope} AND status='pending' AND next_attempt_at=?`);
    complete.run(failed ? "failed" : "pending", Date.now(), failed ? ALBUM_ERROR : "", Number(failed), ...albumArgs(input), STAGED_ALBUM);
    return true;
  });
}
/** User-account media is uploaded as bytes, never as a Bot API file_id. */
export async function enqueuePersonalRelayMedia(input: {
  sourceChatId: number; sourceMessageId: number; sourceDate: number; mediaGroupId: string; albumSourceMessageIds?: readonly number[]; caption: string; captionEntities: unknown;
  mediaKind: "photo" | "animation" | "video"; bytes: Buffer; hasSpoiler: boolean; sourceMediaId: string; mimeType?: string; expectedCustomEmojiCount?: number;
  accountGeneration: string; sourceSelectedAt: number; relayRevision: string;
}): Promise<boolean> {
  const db = getSqlite();
  const current = settings(db);
  if (!enabled(current) || current.relay_revision !== input.relayRevision || !accountAllowed(db, input.sourceChatId, input.accountGeneration, input.sourceSelectedAt)) return false;
  const runtime = state(db);
  if (runtime.ready_until <= Date.now() || runtime.revision !== current.relay_revision || runtime.target_chat_id >= 0) return false;
  if (input.sourceChatId === runtime.target_chat_id || !Number.isSafeInteger(input.sourceDate)
    || input.sourceDate < Math.floor(Math.max(input.sourceSelectedAt, current.relay_started_at) / 1000)) return true;
  const album = input.albumSourceMessageIds !== undefined;
  if (album && (!input.mediaGroupId || !validAlbumIds(input.albumSourceMessageIds!) ||
    !input.albumSourceMessageIds!.includes(input.sourceMessageId) || !["photo", "video"].includes(input.mediaKind))) return false;
  const previousSource = db.prepare("SELECT file_unique_id,media_kind FROM telegram_relay_outbox WHERE source_chat_id=? AND source_message_id=?")
    .get(input.sourceChatId, input.sourceMessageId) as { file_unique_id: string; media_kind: string } | undefined;
  if (previousSource) {
    if (previousSource.file_unique_id !== createHash("sha256").update(input.sourceMediaId).digest("hex") || previousSource.media_kind !== input.mediaKind) return true;
    return observeRelaySourceCaption({ ...input, origin: "account" });
  }
  if (!Buffer.isBuffer(input.bytes) || !input.bytes.length || input.bytes.length > relayMediaMaxBytes(input.mediaKind)) return true;
  const sourceId = createHash("sha256").update(input.sourceMediaId).digest("hex");
  const content = prepareRelayMessage({ chat: { id: input.sourceChatId, type: "channel" },
    message_id: input.sourceMessageId, date: input.sourceDate, media_group_id: input.mediaGroupId || undefined,
    caption: input.caption, caption_entities: input.captionEntities, has_media_spoiler: input.hasSpoiler,
    [input.mediaKind]: input.mediaKind === "photo"
      ? [{ file_id: sourceId, file_unique_id: sourceId, width: 1, height: 1 }]
      : { file_id: sourceId, file_unique_id: sourceId },
  }, { botId: runtime.bot_id, targetChatId: runtime.target_chat_id, startedAt: current.relay_started_at, allowUncaptionedAlbumMember: album });
  if (!content) return true;
  const expectedCustom = Number.isSafeInteger(input.expectedCustomEmojiCount) && Number(input.expectedCustomEmojiCount) >= 0 ? Number(input.expectedCustomEmojiCount) : 0;
  const droppedCustom = content.customEmojiLost || expectedCustom > content.captionEntities.filter(entity => entity.type === "custom_emoji").length;
  const contentError = content.captionTruncated ? CAPTION_LIMIT_ERROR : droppedCustom ? CUSTOM_EMOJI_DROPPED_ERROR : "";
  const mimeType = input.mediaKind === "video" && input.mimeType && /^video\/[a-z0-9.+-]{1,80}$/i.test(input.mimeType)
    ? input.mimeType.toLowerCase() : input.mediaKind === "video" ? "video/mp4" : "";
  const hashes = await relayMediaIdentity(input.bytes, input.mediaKind);
  return transaction(db, () => {
    const latest = settings(db);
    const target = state(db);
    if (!enabled(latest) || latest.relay_revision !== input.relayRevision || target.ready_until <= Date.now()
      || target.target_chat_id !== runtime.target_chat_id || !accountAllowed(db, input.sourceChatId, input.accountGeneration, input.sourceSelectedAt)) return false;
    const keys = [`account:${input.mediaKind}:${sourceId}`, ...identityKeys(input.mediaKind, hashes.contentHash, hashes.visualHash)];
    const now = Date.now(), dayKey = relayDayKey(now);
    const duplicate = mediaOwner(db, dayKey, keys);
    const exists = db.prepare("SELECT 1 FROM telegram_relay_outbox WHERE source_chat_id=? AND source_message_id=?")
      .get(input.sourceChatId, input.sourceMessageId);
    if (duplicate || exists) { db.prepare("UPDATE telegram_relay_state SET skipped_count=skipped_count+1 WHERE id='primary'").run(); return true; }
    const queue = db.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(length(media_bytes)),0) AS bytes FROM telegram_relay_outbox WHERE status IN ('pending','sending')").get() as { count: number; bytes: number };
    if (queue.count >= 128 || queue.bytes + input.bytes.length > QUEUE_MAX_BYTES) {
      // Let an album finish staging even when its own videos exceed the ordinary queue budget.
      if (!album || queue.count >= 138 || queue.bytes + input.bytes.length > QUEUE_MAX_BYTES + MAX_ALBUM_BYTES) return false;
      const own = db.prepare(`SELECT COUNT(*) AS n,COALESCE(SUM(length(media_bytes)),0) AS bytes FROM telegram_relay_outbox
        WHERE ${albumScope} AND status='pending' AND next_attempt_at=?`).get(...albumArgs(input), STAGED_ALBUM) as { n: number; bytes: number };
      if (queue.count - own.n >= 128 || queue.bytes - own.bytes > QUEUE_MAX_BYTES || own.n >= 10 ||
        own.bytes + input.bytes.length > MAX_ALBUM_BYTES) return false;
    }
    const inserted = db.prepare(`INSERT OR IGNORE INTO telegram_relay_outbox
      (source_chat_id,source_message_id,media_group_id,fingerprint,queued_at,revision,media_kind,file_id,file_unique_id,caption,has_spoiler,
       next_attempt_at,origin,account_generation,source_selected_at,media_bytes,content_hash,visual_hash,media_prepared,mime_type,caption_entities,status,last_error)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)`)
      .run(content.sourceChatId, content.sourceMessageId, content.mediaGroupId, content.fingerprint, now, current.relay_revision,
        content.mediaKind, "", sourceId, content.caption, Number(content.hasSpoiler), album ? STAGED_ALBUM : now, "account", input.accountGeneration, input.sourceSelectedAt,
        contentError ? null : input.bytes, hashes.contentHash, hashes.visualHash, mimeType,
        JSON.stringify(content.captionEntities), contentError ? "failed" : "pending", contentError);
    if (inserted.changes) {
      if (album) db.prepare("UPDATE telegram_relay_outbox SET album_source_ids=? WHERE id=?")
        .run(JSON.stringify(input.albumSourceMessageIds), Number(inserted.lastInsertRowid));
      registerMedia(db, Number(inserted.lastInsertRowid), dayKey, keys);
    }
    return true;
  });
}
function synchronize(db: DatabaseSync, current: RelaySettings, identity: number, now = Date.now()): RelayState {
  const previous = state(db);
  if (previous.revision !== current.relay_revision || previous.bot_id !== identity) {
    cancelRelayPending(db, now);
    db.prepare(`UPDATE telegram_relay_state SET revision=?,bot_id=?,
      next_offset=CASE WHEN bot_id=? THEN next_offset ELSE 0 END,
      last_polled_at=CASE WHEN bot_id=? THEN last_polled_at ELSE 0 END,
      next_poll_at=0,target_chat_id=CASE WHEN revision=? THEN target_chat_id ELSE 0 END,
      target_verified_at=0,ready_until=0,last_error='',bot_updates_drained_at=0,bot_updates_gap=0
      WHERE id='primary'`).run(current.relay_revision, identity, identity, identity, current.relay_revision);
  }
  return state(db);
}
export function relayStatus(db: DatabaseSync) {
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, cancelled: 0, skipped: 0 };
  for (const row of db.prepare("SELECT status,COUNT(*) AS count FROM telegram_relay_outbox GROUP BY status").all() as { status: keyof typeof counts; count: number }[]) {
    if (row.status in counts) counts[row.status] += row.count;
  }
  const current = settings(db);
  const runtime = state(db);
  const latest = db.prepare(`SELECT last_error FROM telegram_relay_outbox WHERE revision=? AND status IN ('failed','unknown','sent')
    AND last_error<>'' ORDER BY id DESC LIMIT 1`).get(current?.relay_revision || "") as { last_error: string } | undefined;
  const custom = db.prepare(`SELECT last_error FROM telegram_relay_outbox WHERE status IN ('failed','unknown','sent')
    AND revision=? AND last_error<>'' AND (instr(caption_entities,'"custom_emoji"')>0 OR last_error=?)
    ORDER BY id DESC LIMIT 1`).get(current?.relay_revision || "", CUSTOM_EMOJI_DROPPED_ERROR) as { last_error: string } | undefined;
  counts.skipped += runtime.skipped_count;
  return { ready: enabled(current) && runtime.revision === current.relay_revision && runtime.ready_until > Date.now() && runtime.target_chat_id < 0,
    counts, lastError: current?.relay_enabled === 1 ? (!current.token_ciphertext ? TOKEN_ERROR : runtime.last_error || custom?.last_error || latest?.last_error || "") : "",
    lastPolledAt: runtime.last_polled_at || null, captionWatch: relayCaptionWatchStatus(db) };
}
function currentClaim(db: DatabaseSync, claim: PollClaim, now: number): boolean {
  const current = settings(db);
  if (!enabled(current) || current.relay_revision !== claim.settings.relay_revision
    || current.relay_chat_id !== claim.settings.relay_chat_id || current.token_ciphertext !== claim.settings.token_ciphertext) return false;
  return Boolean(db.prepare(`SELECT 1 FROM telegram_relay_state WHERE id='primary' AND revision=?
    AND poll_lease_id=? AND poll_lease_until>?`).get(current.relay_revision, claim.leaseId, now));
}
function finishPoll(db: DatabaseSync, claim: PollClaim) {
  db.prepare("UPDATE telegram_relay_state SET poll_lease_id='',poll_lease_until=0 WHERE id='primary' AND poll_lease_id=?").run(claim.leaseId);
}
function report(error: string) {
  if (error === TARGET_ERROR) console.warn("Telegram photo relay is waiting for target access.");
  else if (error === TARGET_CHANGED_ERROR) console.warn("Telegram photo relay is waiting for target identity confirmation.");
  else if (error === TOKEN_ERROR) console.warn("Telegram photo relay is waiting for valid bot credentials.");
  else console.warn("Telegram photo relay connection could not be verified.");
}
function failPoll(db: DatabaseSync, claim: PollClaim, now: number, error: string, delay = VERIFY_MS) {
  if (currentClaim(db, claim, now)) {
    const previous = state(db);
    const transient = error === TEMP_ERROR;
    db.prepare(`UPDATE telegram_relay_state SET ready_until=CASE WHEN ? THEN ready_until ELSE 0 END,
      next_poll_at=?,last_error=?,bot_updates_drained_at=0 WHERE id='primary' AND poll_lease_id=?`)
      .run(Number(transient), Math.min(Number.MAX_SAFE_INTEGER, now + (transient ? TRANSIENT_VERIFY_RETRY_MS : delay)), error, claim.leaseId);
    if (previous.last_error !== error) report(error);
  }
  finishPoll(db, claim);
}
function allowedMember(chat: Record<string, unknown>, member: Record<string, unknown>): boolean {
  if (member.status === "creator") return true;
  if (member.status === "administrator") return chat.type !== "channel" || member.can_post_messages === true;
  if (chat.type === "channel") return false;
  const permissions = typeof chat.permissions === "object" && chat.permissions !== null ? chat.permissions as Record<string, unknown> : {};
  if (member.status === "member") return permissions.can_send_messages !== false && permissions.can_send_photos !== false;
  return member.status === "restricted" && member.is_member === true && member.can_send_messages === true
    && member.can_send_photos === true;
}
async function verifyTarget(token: string, claim: Pick<PollClaim, "settings" | "botId">): Promise<{ targetId: number } | { error: string }> {
  const target = /^-[1-9]\d*$/.test(claim.settings.relay_chat_id) ? Number(claim.settings.relay_chat_id) : claim.settings.relay_chat_id;
  const [me, chat] = await Promise.all([
    telegramRequest(token, "getMe"), telegramRequest(token, "getChat", { chat_id: target }),
  ]).catch(() => [null, null]);
  if (me && !me.ok && me.code === 401) return { error: TOKEN_ERROR };
  if (!me?.ok || me.result.is_bot !== true || me.result.id !== claim.botId
    || typeof me.result.username !== "string" || me.result.username.toLowerCase() !== "freebonus365bot") return { error: me?.ok ? TOKEN_ERROR : TEMP_ERROR };
  if (!chat?.ok) return { error: chat && (chat.code === 400 || chat.code === 403) ? TARGET_ERROR : TEMP_ERROR };
  if (typeof chat.result.id !== "number" || !Number.isSafeInteger(chat.result.id) || chat.result.id >= 0
    || !["group", "supergroup", "channel"].includes(String(chat.result.type))) return { error: TARGET_ERROR };
  const member = await telegramRequest(token, "getChatMember", { chat_id: chat.result.id, user_id: claim.botId }).catch(() => null);
  if (!member?.ok) return { error: member && (member.code === 400 || member.code === 403) ? TARGET_ERROR : TEMP_ERROR };
  if (!allowedMember(chat.result, member.result)) return { error: TARGET_ERROR };
  return { targetId: chat.result.id };
}

/** Start a potentially forty-second caption RPC only with a fresh target check. */
async function captionTargetWindow(token: string, snapshot: RelaySettings, identity: number, clock: () => number): Promise<boolean> {
  const db = getSqlite(), runtime = state(db), now = clock();
  if (runtime.target_chat_id >= 0 || runtime.ready_until <= now || runtime.revision !== snapshot.relay_revision) return false;
  if (runtime.ready_until > now + 45_000) return true;
  const verified = await verifyTarget(token, { settings: snapshot, botId: identity }).catch(() => ({ error: TEMP_ERROR }));
  return transaction(db, () => {
    const latest = settings(db), active = state(db), at = clock();
    if (!enabled(latest) || latest.relay_revision !== snapshot.relay_revision || latest.token_ciphertext !== snapshot.token_ciphertext
      || active.target_chat_id !== runtime.target_chat_id || active.revision !== snapshot.relay_revision) return false;
    if ("error" in verified || verified.targetId !== runtime.target_chat_id) {
      const error = "error" in verified ? verified.error : TARGET_CHANGED_ERROR;
      // A transport failure is not proof permissions were revoked. It still
      // defers this operation without extending the old validation window.
      if (error !== TEMP_ERROR) db.prepare("UPDATE telegram_relay_state SET ready_until=0,last_error=? WHERE id='primary'").run(error);
      return false;
    }
    db.prepare("UPDATE telegram_relay_state SET target_verified_at=?,ready_until=?,last_error='' WHERE id='primary'")
      .run(at, at + VERIFY_MS);
    return true;
  });
}

/** The brand bot only publishes. Sources are read by the connected personal account. */
export async function pollTelegramRelayOnce(decryptToken: DecryptToken, clock = Date.now) {
  const db = getSqlite();
  const snapshot = settings(db);
  if (!enabled(snapshot)) { transaction(db, () => cancelRelayPending(db, clock())); return; }
  let token = "";
  try { token = decryptToken(snapshot.token_ciphertext); } catch { /* Never expose stored credentials. */ }
  const identity = botId(token);
  if (!token || !identity) {
    const previous = state(db);
    db.prepare("UPDATE telegram_relay_state SET ready_until=0,last_error=?,bot_updates_drained_at=0 WHERE id='primary'").run(TOKEN_ERROR);
    if (previous.last_error !== TOKEN_ERROR) report(TOKEN_ERROR);
    return;
  }
  const claim = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const runtime = synchronize(db, current, identity, clock());
    const now = clock();
    if (runtime.poll_lease_until > now || runtime.next_poll_at > now) return null;
    const leaseId = randomUUID();
    db.prepare("UPDATE telegram_relay_state SET poll_lease_id=?,poll_lease_until=? WHERE id='primary'").run(leaseId, now + LEASE_MS);
    return { settings: current, botId: identity, leaseId };
  });
  if (!claim) return;
  const verified = await verifyTarget(token, claim).catch(() => ({ error: TEMP_ERROR }));
  transaction(db, () => {
    const now = clock();
    if (!currentClaim(db, claim, now)) { finishPoll(db, claim); return; }
    if ("error" in verified) { failPoll(db, claim, now, verified.error); return; }
    const previous = state(db);
    if (previous.target_chat_id < 0 && previous.target_chat_id !== verified.targetId) {
      failPoll(db, claim, now, TARGET_CHANGED_ERROR);
      return;
    }
    db.prepare(`UPDATE telegram_relay_state SET target_chat_id=?,target_verified_at=?,ready_until=?,last_error='',
      last_polled_at=?,next_poll_at=?,poll_lease_id='',poll_lease_until=0
      WHERE id='primary' AND poll_lease_id=?`).run(verified.targetId, now, now + VERIFY_MS, now, now + TARGET_CHECK_MS, claim.leaseId);
    if (previous.target_chat_id !== verified.targetId || previous.target_verified_at === 0 || previous.last_error) console.info("Telegram photo relay is ready.");
  });
}

function ownsSend(db: DatabaseSync, claim: SendClaim, now: number): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM telegram_relay_outbox WHERE id=? AND status='sending' AND lease_id=? AND lease_until>?
    AND EXISTS(SELECT 1 FROM telegram_relay_state WHERE id='primary' AND send_lease_id=? AND send_lease_until>?)`)
    .get(claim.job.id, claim.job.lease_id, now, claim.job.lease_id, now));
}
function sendAllowed(db: DatabaseSync, claim: SendClaim, now: number): boolean {
  const current = settings(db);
  const runtime = state(db);
  return enabled(current) && current.relay_revision === claim.settings.relay_revision
    && current.relay_chat_id === claim.settings.relay_chat_id && current.token_ciphertext === claim.settings.token_ciphertext
    && runtime.revision === current.relay_revision && runtime.ready_until > now && runtime.target_chat_id === claim.targetChatId
    && claim.job.source_chat_id !== runtime.target_chat_id && ownsSend(db, claim, now)
    && !db.prepare("SELECT 1 FROM telegram_relay_outbox WHERE id=? AND source_content_hash LIKE 'invalid:%'").get(claim.job.id)
    && sourceAllowed(db, claim.job);
}
/** No Telegram send request has been submitted at these call sites. */
function releaseUnsubmittedSend(db: DatabaseSync, claim: SendClaim) {
  db.prepare(`UPDATE telegram_relay_outbox SET status=CASE WHEN source_content_hash LIKE 'invalid:%' THEN 'pending' ELSE 'cancelled' END,
    media_bytes=CASE WHEN source_content_hash LIKE 'invalid:%' THEN media_bytes ELSE NULL END,
    lease_id='',lease_until=0 WHERE id=? AND status='sending' AND lease_id=?`).run(claim.job.id, claim.job.lease_id);
}
function storedCaptionEntities(job: RelayJob): RelayCaptionEntity[] | null {
  try {
    const parsed: unknown = JSON.parse(job.caption_entities);
    if (!Array.isArray(parsed)) return null;
    const entities = normalizeRelayCaptionEntities(job.caption, parsed);
    return entities.length === parsed.length ? entities : null;
  } catch { return null; }
}
function deliveryWarning(caption: string, entities: RelayCaptionEntity[], actual: unknown): string {
  const inspected = inspectRelayDelivery(caption, entities, actual);
  return !inspected.captionMatches ? CAPTION_CHANGED_ERROR
    : !inspected.customEmojiPreserved ? CUSTOM_EMOJI_CHANGED_ERROR
    : !inspected.linksSafe ? CAPTION_LINKS_CHANGED_ERROR
    : !inspected.buttonsMatch ? CAPTION_BUTTONS_CHANGED_ERROR
    : !inspected.formattingPreserved ? CAPTION_CHANGED_ERROR : "";
}
function messageIdentityMatches(actual: Record<string, unknown>, targetChatId: number, messageId?: number | null): boolean {
  const chat = actual.chat;
  return typeof actual.message_id === "number" && Number.isSafeInteger(actual.message_id) && actual.message_id > 0
    && (messageId === undefined || actual.message_id === messageId)
    && chat !== null && typeof chat === "object" && !Array.isArray(chat) && (chat as Record<string, unknown>).id === targetChatId;
}
function ownsCaptionEdit(db: DatabaseSync, claim: CaptionEditClaim, now: number, phase: "attempting" | "account_attempting" | "account_rechecking" = "attempting"): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM telegram_relay_outbox WHERE id=? AND status='sent' AND message_id=?
    AND source_version=? AND caption_edit_attempted_at>0 AND caption_edit_outcome=? AND lease_id=? AND lease_until>?
    AND EXISTS(SELECT 1 FROM telegram_relay_state WHERE id='primary' AND caption_lease_id=? AND caption_lease_until>?)`)
    .get(claim.job.id, claim.job.message_id, claim.job.source_version, phase, claim.job.lease_id, now, claim.job.lease_id, now));
}
function captionEditAllowed(db: DatabaseSync, claim: CaptionEditClaim, now: number, phase: "attempting" | "account_attempting" | "account_rechecking" = "attempting"): boolean {
  const current = settings(db), runtime = state(db);
  return enabled(current) && current.relay_revision === claim.settings.relay_revision
    && current.relay_chat_id === claim.settings.relay_chat_id && current.token_ciphertext === claim.settings.token_ciphertext
    && runtime.revision === current.relay_revision && runtime.ready_until > now && runtime.target_chat_id === claim.targetChatId
    && claim.job.revision === current.relay_revision && claim.job.source_chat_id !== claim.targetChatId
    && ownsCaptionEdit(db, claim, now, phase)
    && sourceAllowed(db, claim.job);
}
function auditCaptionEdit(outcome: "preserved" | "changed" | "rejected" | "uncertain" | "invalid", expected: RelayCaptionEntity[], actual?: unknown, caption = "") {
  const inspected = actual ? inspectRelayDelivery(caption, expected, actual) : null;
  console.info("Telegram relay caption edit check.", JSON.stringify({ outcome,
    expectedCustomEmoji: expected.filter(entity => entity.type === "custom_emoji").length,
    returnedCustomEmoji: actual && typeof actual === "object" && Array.isArray((actual as Record<string, unknown>).caption_entities)
      ? ((actual as Record<string, unknown>).caption_entities as Record<string, unknown>[]).filter(entity => entity?.type === "custom_emoji").length : 0,
    captionMatches: inspected?.captionMatches ?? false, customEmojiPreserved: inspected?.customEmojiPreserved ?? false,
    linksSafe: inspected?.linksSafe ?? false, buttonsMatch: inspected?.buttonsMatch ?? false,
  }));
}
/** One Bot edit may be followed by one qualified personal-account edit; media is never sent again. */
async function repairTelegramRelayCaptionOnce(token: string, identity: number, snapshot: RelaySettings, clock: () => number,
  outboxId?: number): Promise<boolean> {
  const db = getSqlite();
  const claim = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const runtime = synchronize(db, current, identity, clock()), now = clock();
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='uncertain',last_error=?,lease_id='',lease_until=0
      WHERE status='sent' AND caption_edit_outcome='attempting' AND lease_until<=?`).run(CAPTION_EDIT_UNCERTAIN_ERROR, now);
    if (runtime.ready_until <= now || runtime.target_chat_id >= 0 || runtime.caption_lease_until > now || runtime.next_caption_at > now || runtime.send_lease_until > now) return null;
    const placeholders = REPAIRABLE_CAPTION_ERRORS.map(() => "?").join(",");
    const job = db.prepare(`SELECT * FROM telegram_relay_outbox WHERE origin='account' AND source_selected_at>0 AND status='sent' AND revision=?
      AND message_id>0 AND sent_at>=? AND sent_at<=? AND caption_edit_attempted_at=0 AND last_error IN (${placeholders})
      AND source_content_hash NOT LIKE 'invalid:%'
      AND (?=0 OR id=?)
      AND (NOT EXISTS(SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=telegram_relay_outbox.id AND e.outcome<>'applied_before_send')
        OR (media_group_id<>'' AND caption_edit_outcome='album_buttons_due' AND EXISTS(
          SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=telegram_relay_outbox.id AND e.source_version=telegram_relay_outbox.source_version
          AND e.status='confirmed' AND e.baseline_caption='' AND e.caption=telegram_relay_outbox.caption)))
      ORDER BY sent_at DESC,id DESC LIMIT 1`).get(current.relay_revision, now - CAPTION_EDIT_WINDOW_MS, now, ...REPAIRABLE_CAPTION_ERRORS,
        outboxId || 0, outboxId || 0) as RelayJob | undefined;
    if (!job) return null;
    const entities = storedCaptionEntities(job);
    const preparedSafe = entities && inspectRelayDelivery(job.caption, entities,
      { caption: job.caption, caption_entities: entities, reply_markup: { inline_keyboard: relayKeyboard() } }).linksSafe;
    if (!Number.isSafeInteger(job.message_id) || Number(job.message_id) <= 0
      || job.source_chat_id === runtime.target_chat_id || !entities || job.caption.length > 1024
      || !preparedSafe
      || !sourceAllowed(db, job)) {
      db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_attempted_at=?,caption_edit_outcome='invalid',last_error=? WHERE id=? AND caption_edit_attempted_at=0`)
        .run(now, !entities ? !job.caption_entities ? LEGACY_CAPTION_ERROR : CAPTION_DATA_ERROR
          : !preparedSafe ? CAPTION_UNSAFE_LINKS_ERROR : CAPTION_EDIT_INVALID_ERROR, job.id);
      return { invalid: true as const, entities: entities || [] };
    }
    const leaseId = randomUUID();
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id=?,caption_lease_until=?,next_caption_at=? WHERE id='primary'")
      .run(leaseId, now + LEASE_MS, now + SEND_MS);
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_attempted_at=?,caption_edit_outcome='attempting',lease_id=?,lease_until=?
      WHERE id=? AND status='sent' AND caption_edit_attempted_at=0`).run(now, leaseId, now + LEASE_MS, job.id);
    return { settings: current, targetChatId: runtime.target_chat_id, entities,
      job: { ...job, caption_edit_attempted_at: now, caption_edit_outcome: "attempting", lease_id: leaseId, lease_until: now + LEASE_MS } };
  });
  if (!claim) return false;
  if ("invalid" in claim) { auditCaptionEdit("invalid", claim.entities); return true; }
  if (!captionEditAllowed(db, claim, clock())) {
    transaction(db, () => {
      if (ownsCaptionEdit(db, claim, clock())) db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='invalid',last_error=?,lease_id='',lease_until=0
        WHERE id=? AND lease_id=?`).run(CAPTION_EDIT_INVALID_ERROR, claim.job.id, claim.job.lease_id);
      db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0 WHERE id='primary' AND caption_lease_id=?").run(claim.job.lease_id);
    });
    auditCaptionEdit("invalid", claim.entities); return true;
  }
  const reply = await telegramRequest(token, "editMessageCaption", { chat_id: claim.targetChatId, message_id: claim.job.message_id,
    caption: claim.job.caption, caption_entities: claim.entities, reply_markup: { inline_keyboard: relayKeyboard() } }).catch(() => null);
  let outcome: "preserved" | "changed" | "rejected" | "uncertain" | "invalid" = "uncertain";
  transaction(db, () => {
    const now = clock();
    if (!ownsCaptionEdit(db, claim, now)) return;
    let error = CAPTION_EDIT_UNCERTAIN_ERROR, nextSend = now + SEND_MS;
    if (!captionEditAllowed(db, claim, now)) { outcome = "uncertain"; error = CAPTION_EDIT_INVALID_ERROR; }
    else if (reply?.ok) {
      if (!messageIdentityMatches(reply.result, claim.targetChatId, claim.job.message_id)) { outcome = "invalid"; error = CAPTION_EDIT_INVALID_ERROR; }
      else { error = deliveryWarning(claim.job.caption, claim.entities, reply.result); outcome = error ? "changed" : "preserved"; }
    } else if (reply && !reply.ok && reply.code >= 400 && reply.code < 500) {
      outcome = "rejected"; error = CAPTION_EDIT_REJECTED_ERROR;
      if (reply.code === 429) {
        nextSend = Math.min(Number.MAX_SAFE_INTEGER, now + Math.max(SEND_MS, reply.retryAfter * 1000));
        db.prepare("UPDATE telegram_relay_state SET next_send_at=MAX(next_send_at,?) WHERE id='primary'").run(nextSend);
      }
      if (reply.code === 401 || reply.code === 403) {
        const accessError = reply.code === 401 ? TOKEN_ERROR : TARGET_ERROR;
        nextSend = now + VERIFY_MS;
        db.prepare(`UPDATE telegram_relay_state SET ready_until=0,next_poll_at=MAX(next_poll_at,?),last_error=?
          WHERE id='primary' AND caption_lease_id=?`).run(nextSend, accessError, claim.job.lease_id);
      }
    }
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome=?,last_error=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?`)
      .run(outcome, error, claim.job.id, claim.job.lease_id);
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0,next_caption_at=MAX(next_caption_at,?) WHERE id='primary' AND caption_lease_id=?")
      .run(nextSend, claim.job.lease_id);
  });
  auditCaptionEdit(outcome, claim.entities, reply?.ok ? reply.result : undefined, claim.job.caption);
  return true;
}

const ACCOUNT_CAPTION_REASONS = new Set([
  "input_invalid", "expected_entities_invalid", "expected_links_unsafe", "expected_buttons_invalid",
  "stored_entities_invalid", "stored_entities_mismatch", "message_not_found", "message_identity_invalid",
  "message_not_direct_post", "media_invalid", "actual_entities_unsupported", "caption_mismatch",
  "actual_links_unsafe", "buttons_mismatch", "target_unqualified", "account_unqualified", "source_inactive",
  "ready_to_edit", "already_preserved",
]);
function safeAccountCaptionReason(value: unknown, attempted: boolean): string {
  return typeof value === "string" && ACCOUNT_CAPTION_REASONS.has(value) ? value : attempted ? "helper_result" : "helper_preflight";
}
function auditAccountCaptionEdit(outcome: string, entities: RelayCaptionEntity[], attempted: boolean, waitingCount: number, reason: string, persisted: boolean) {
  console.info("Telegram relay account caption edit check.", JSON.stringify({ outcome, attempted, waitingCount, reason, persisted,
    expectedCustomEmoji: entities.filter(entity => entity.type === "custom_emoji").length,
    verified: outcome === "account_preserved",
  }));
}
function accountInvalidOutcome(job: RelayJob): "account_invalid" | "account_invalid_final" {
  return job.caption_edit_recheck_count === 0 ? "account_invalid" : "account_invalid_final";
}
function auditBlockedCaptionRecovery(outcome: string, entities: RelayCaptionEntity[], waitingCount: number, reason: string, persisted: boolean, attempted = false) {
  console.info("Telegram relay blocked caption recovery.", JSON.stringify({ outcome, attempted, waitingCount, reason, persisted,
    expectedCustomEmoji: entities.filter(entity => entity.type === "custom_emoji").length,
    verified: outcome === "account_preserved",
  }));
}
/** Preflight-only failures receive bounded leased read-only validation before any editor can see them. */
async function recheckTelegramRelayCaptionWithAccountOnce(identity: number, snapshot: RelaySettings, clock: () => number): Promise<boolean> {
  const db = getSqlite();
  const claim = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const runtime = synchronize(db, current, identity, clock()), now = clock();
    const expired = db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='account_invalid_final',last_error=?,lease_id='',lease_until=0
      WHERE status='sent' AND caption_edit_outcome='account_rechecking' AND lease_until<=?`).run(CAPTION_EDIT_INVALID_ERROR, now);
    if (expired.changes) return { expired: true as const };
    if (runtime.ready_until <= now || runtime.target_chat_id >= 0 || runtime.caption_lease_until > now || runtime.next_caption_at > now) return null;
    const job = db.prepare(`SELECT * FROM telegram_relay_outbox WHERE origin='account' AND source_selected_at>0 AND status='sent' AND revision=? AND message_id>0
      AND sent_at>=? AND sent_at<=? AND next_attempt_at<=? AND caption_edit_attempted_at>0
      AND instr(caption_entities,'"custom_emoji"')>0
      AND source_content_hash NOT LIKE 'invalid:%'
      AND NOT EXISTS(SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=telegram_relay_outbox.id AND e.outcome<>'applied_before_send')
      AND ((caption_edit_outcome='account_invalid' AND caption_edit_recheck_count=0)
        OR (caption_edit_outcome='account_invalid_final' AND caption_edit_recheck_count=1 AND caption_metadata_recovery_count=0)
        OR (caption_edit_outcome IN ('account_recheck_waiting_1','account_recheck_waiting_2','account_recheck_waiting_3') AND caption_edit_recheck_count=1))
      ORDER BY sent_at DESC,id DESC LIMIT 1`).get(current.relay_revision, now - CAPTION_EDIT_WINDOW_MS, now, now) as RelayJob | undefined;
    if (!job) return null;
    const entities = storedCaptionEntities(job);
    const preparedSafe = entities && inspectRelayDelivery(job.caption, entities,
      { caption: job.caption, caption_entities: entities, reply_markup: { inline_keyboard: relayKeyboard() } }).linksSafe;
    const waitingCount = Number(/^account_recheck_waiting_([1-3])$/.exec(job.caption_edit_outcome)?.[1] || 0);
    const increment = job.caption_edit_outcome === "account_invalid" ? 1 : 0;
    const metadataIncrement = Number(job.caption_edit_outcome === "account_invalid_final");
    if (!Number.isSafeInteger(job.message_id) || Number(job.message_id) <= 0 || !entities
      || !entities.some(entity => entity.type === "custom_emoji") || job.caption.length > 1024 || !preparedSafe
      || job.source_chat_id === runtime.target_chat_id
      || !sourceAllowed(db, job)) {
      const changed = db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='account_invalid_final',caption_edit_attempted_at=?,last_error=?,
        caption_edit_recheck_count=caption_edit_recheck_count+?,caption_metadata_recovery_count=caption_metadata_recovery_count+? WHERE id=?`)
        .run(now, !preparedSafe ? CAPTION_UNSAFE_LINKS_ERROR : CAPTION_EDIT_INVALID_ERROR, increment, metadataIncrement, job.id);
      return { invalid: true as const, entities: entities || [], waitingCount, persisted: changed.changes > 0 };
    }
    const leaseId = randomUUID();
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id=?,caption_lease_until=?,next_caption_at=? WHERE id='primary'")
      .run(leaseId, now + LEASE_MS, now + SEND_MS);
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='account_rechecking',caption_edit_attempted_at=?,lease_id=?,lease_until=?,
      caption_edit_recheck_count=caption_edit_recheck_count+?,caption_metadata_recovery_count=caption_metadata_recovery_count+?
      WHERE id=? AND status='sent'`).run(now, leaseId, now + LEASE_MS, increment, metadataIncrement, job.id);
    return { settings: current, targetChatId: runtime.target_chat_id, entities, waitingCount,
      job: { ...job, caption_edit_outcome: "account_rechecking", caption_edit_attempted_at: now,
        caption_edit_recheck_count: job.caption_edit_recheck_count + increment,
        caption_metadata_recovery_count: job.caption_metadata_recovery_count + metadataIncrement, lease_id: leaseId, lease_until: now + LEASE_MS } };
  });
  if (!claim) return false;
  if ("expired" in claim) { auditBlockedCaptionRecovery("account_invalid_final", [], 0, "worker_lease_lost", true); return true; }
  if ("invalid" in claim) { auditBlockedCaptionRecovery("account_invalid_final", claim.entities, claim.waitingCount, "worker_job_invalid", claim.persisted === true); return true; }
  let result: { state: string; attempted: boolean; outcome: "ready" | "preserved" | "invalid" | "unavailable" | "rejected"; reason?: string; retryAt?: number };
  let callReason: string | null = null;
  try {
    const { recheckVerifiedRelayCaptionWithAccount } = await import("./telegram-account");
    if (captionEditAllowed(db, claim, clock(), "account_rechecking")) {
      result = await recheckVerifiedRelayCaptionWithAccount({ targetChatId: claim.targetChatId, relayRevision: claim.settings.relay_revision,
        messageId: claim.job.message_id!, caption: claim.job.caption, captionEntities: claim.entities });
    } else { result = { state: "unavailable", attempted: false, outcome: "invalid" }; callReason = "worker_guard_changed"; }
  } catch { result = { state: "unavailable", attempted: false, outcome: "unavailable" }; callReason = "helper_exception"; }
  let outcome = "account_invalid_final", waited = claim.waitingCount, persisted = false, reason = "worker_lease_lost";
  transaction(db, () => {
    const now = clock();
    if (!ownsCaptionEdit(db, claim, now, "account_rechecking")) return;
    reason = callReason || safeAccountCaptionReason(result.reason, false);
    let error = CAPTION_EDIT_INVALID_ERROR, nextAttempt = now;
    if (result.attempted) { outcome = "account_uncertain"; error = ACCOUNT_CAPTION_UNCERTAIN_ERROR; }
    else if (!captionEditAllowed(db, claim, now, "account_rechecking")) reason = "worker_result_guard_changed";
    else if (result.state === "busy" || result.state === "backoff") {
      if (claim.waitingCount < 3) {
        waited = claim.waitingCount + 1; outcome = `account_recheck_waiting_${waited}`;
        const retryAt = Number.isSafeInteger(result.retryAt) && Number(result.retryAt) > now ? Number(result.retryAt) : 0;
        nextAttempt = Math.max(now + 5000, retryAt);
      } else { outcome = "account_unavailable_final"; error = ACCOUNT_CAPTION_UNAVAILABLE_ERROR; }
    } else if (result.state === "ok" && result.outcome === "ready") {
      outcome = "account_revalidated"; error = CUSTOM_EMOJI_CHANGED_ERROR;
    } else if (result.state === "ok" && result.outcome === "preserved") {
      outcome = "account_preserved"; error = "";
    } else if (result.outcome === "unavailable") { outcome = "account_unavailable_final"; error = ACCOUNT_CAPTION_UNAVAILABLE_ERROR; }
    persisted = db.prepare("UPDATE telegram_relay_outbox SET caption_edit_outcome=?,last_error=?,next_attempt_at=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
      .run(outcome, error, nextAttempt, claim.job.id, claim.job.lease_id).changes > 0;
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0,next_caption_at=MAX(next_caption_at,?) WHERE id='primary' AND caption_lease_id=?")
      .run(now + SEND_MS, claim.job.lease_id);
  });
  auditBlockedCaptionRecovery(outcome, claim.entities, waited, reason, persisted, result.attempted);
  return true;
}
/** An incomplete or rejected Bot edit can reach this qualified custom-emoji fallback. */
async function repairTelegramRelayCaptionWithAccountOnce(identity: number, snapshot: RelaySettings, clock: () => number): Promise<boolean> {
  const db = getSqlite();
  const claim = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const runtime = synchronize(db, current, identity, clock()), now = clock();
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='account_uncertain',last_error=?,lease_id='',lease_until=0
      WHERE status='sent' AND caption_edit_outcome='account_attempting' AND lease_until<=?`).run(ACCOUNT_CAPTION_UNCERTAIN_ERROR, now);
    if (runtime.ready_until <= now || runtime.target_chat_id >= 0 || runtime.caption_lease_until > now || runtime.next_caption_at > now) return null;
    const job = db.prepare(`SELECT * FROM telegram_relay_outbox WHERE origin='account' AND source_selected_at>0 AND status='sent' AND revision=? AND message_id>0
      AND sent_at>=? AND sent_at<=? AND next_attempt_at<=? AND caption_edit_attempted_at>0
      AND source_content_hash NOT LIKE 'invalid:%'
      AND NOT EXISTS(SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=telegram_relay_outbox.id AND e.outcome<>'applied_before_send')
      AND ((caption_edit_outcome IN ('changed','account_revalidated','account_waiting_1','account_waiting_2','account_waiting_3') AND last_error=?)
        OR (caption_edit_outcome='account_unavailable' AND last_error=?)
        OR (caption_edit_outcome='rejected' AND last_error=? AND instr(caption_entities,'"custom_emoji"')>0))
      ORDER BY sent_at DESC,id DESC LIMIT 1`).get(current.relay_revision, now - CAPTION_EDIT_WINDOW_MS, now, now,
        CUSTOM_EMOJI_CHANGED_ERROR, ACCOUNT_CAPTION_UNAVAILABLE_ERROR, CAPTION_EDIT_REJECTED_ERROR) as RelayJob | undefined;
    if (!job) return null;
    const entities = storedCaptionEntities(job);
    const preparedSafe = entities && inspectRelayDelivery(job.caption, entities,
      { caption: job.caption, caption_entities: entities, reply_markup: { inline_keyboard: relayKeyboard() } }).linksSafe;
    const waitingCount = Number(/^account_waiting_([1-3])$/.exec(job.caption_edit_outcome)?.[1] || 0);
    if (!Number.isSafeInteger(job.message_id) || Number(job.message_id) <= 0 || !entities
      || !entities.some(entity => entity.type === "custom_emoji") || job.caption.length > 1024 || !preparedSafe
      || job.source_chat_id === runtime.target_chat_id
      || !sourceAllowed(db, job)) {
      const outcome = accountInvalidOutcome(job);
      const changed = db.prepare("UPDATE telegram_relay_outbox SET caption_edit_outcome=?,caption_edit_attempted_at=?,last_error=? WHERE id=?")
        .run(outcome, now, !preparedSafe ? CAPTION_UNSAFE_LINKS_ERROR : CAPTION_EDIT_INVALID_ERROR, job.id);
      return { invalid: true as const, entities: entities || [], waitingCount, persisted: changed.changes > 0, outcome };
    }
    const leaseId = randomUUID();
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id=?,caption_lease_until=?,next_caption_at=? WHERE id='primary'")
      .run(leaseId, now + LEASE_MS, now + SEND_MS);
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='account_attempting',caption_edit_attempted_at=?,lease_id=?,lease_until=?
      WHERE id=? AND status='sent'`).run(now, leaseId, now + LEASE_MS, job.id);
    return { settings: current, targetChatId: runtime.target_chat_id, entities, waitingCount,
      job: { ...job, caption_edit_outcome: "account_attempting", caption_edit_attempted_at: now, lease_id: leaseId, lease_until: now + LEASE_MS } };
  });
  if (!claim) return false;
  if ("invalid" in claim) { auditAccountCaptionEdit(claim.outcome!, claim.entities, false, claim.waitingCount, "worker_job_invalid", claim.persisted === true); return true; }
  const invalidOutcome = accountInvalidOutcome(claim.job);
  if (!captionEditAllowed(db, claim, clock(), "account_attempting")) {
    let persisted = false;
    transaction(db, () => {
      if (ownsCaptionEdit(db, claim, clock(), "account_attempting")) persisted = db.prepare(`UPDATE telegram_relay_outbox
        SET caption_edit_outcome=?,last_error=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?`)
        .run(invalidOutcome, CAPTION_EDIT_INVALID_ERROR, claim.job.id, claim.job.lease_id).changes > 0;
      db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0 WHERE id='primary' AND caption_lease_id=?").run(claim.job.lease_id);
    });
    auditAccountCaptionEdit(invalidOutcome, claim.entities, false, claim.waitingCount, persisted ? "worker_guard_changed" : "worker_lease_lost", persisted); return true;
  }
  let result: { state: string; attempted: boolean; outcome: "preserved" | "changed" | "rejected" | "uncertain" | "invalid" | "unavailable"; retryAt?: number | null; reason?: string };
  let callReason: string | null = null;
  try {
    const { editVerifiedRelayCaptionWithAccount } = await import("./telegram-account");
    // The account helper separately revalidates membership, Premium/admin
    // qualification, source generation and the actual post's safe links/buttons.
    if (captionEditAllowed(db, claim, clock(), "account_attempting")) {
      result = await editVerifiedRelayCaptionWithAccount({ targetChatId: claim.targetChatId, relayRevision: claim.settings.relay_revision,
        messageId: claim.job.message_id!, caption: claim.job.caption, captionEntities: claim.entities });
    } else { result = { state: "unavailable", attempted: false, outcome: "invalid" }; callReason = "worker_guard_changed"; }
  } catch { result = { state: "unavailable", attempted: true, outcome: "uncertain" }; callReason = "helper_exception"; }
  let outcome = "account_uncertain", waited = claim.waitingCount, persisted = false, reason = "worker_lease_lost";
  transaction(db, () => {
    const now = clock();
    if (!ownsCaptionEdit(db, claim, now, "account_attempting")) return;
    reason = callReason || safeAccountCaptionReason(result.reason, result.attempted);
    let error = ACCOUNT_CAPTION_UNCERTAIN_ERROR, nextSend = now + SEND_MS, nextAttempt = now;
    if (!captionEditAllowed(db, claim, now, "account_attempting")) {
      outcome = result.attempted ? "account_uncertain" : invalidOutcome;
      error = CAPTION_EDIT_INVALID_ERROR; reason = callReason === "worker_guard_changed" ? callReason : "worker_result_guard_changed";
    } else if (!result.attempted && (result.state === "busy" || result.state === "backoff")) {
      if (claim.waitingCount < 3) {
        waited = claim.waitingCount + 1; outcome = `account_waiting_${waited}`; error = CUSTOM_EMOJI_CHANGED_ERROR;
        const retryAt = Number.isSafeInteger(result.retryAt) && Number(result.retryAt) > now ? Number(result.retryAt) : 0;
        nextAttempt = Math.max(now + 5000, retryAt);
      } else { outcome = "account_unavailable_final"; error = ACCOUNT_CAPTION_UNAVAILABLE_ERROR; }
    } else {
      const resolved = result.attempted && (result.outcome === "unavailable" || result.outcome === "invalid") ? "uncertain" : result.outcome;
      const transientPreflight = !result.attempted && result.state === "unavailable" && claim.job.caption_edit_recheck_count === 0;
      outcome = resolved === "unavailable" ? transientPreflight ? "account_invalid" : "account_unavailable_final"
        : resolved === "invalid" ? invalidOutcome : `account_${resolved}`;
      error = resolved === "preserved" ? "" : resolved === "changed" ? CUSTOM_EMOJI_CHANGED_ERROR
        : resolved === "rejected" ? ACCOUNT_CAPTION_REJECTED_ERROR : resolved === "invalid" ? CAPTION_EDIT_INVALID_ERROR
        : resolved === "unavailable" ? ACCOUNT_CAPTION_UNAVAILABLE_ERROR : ACCOUNT_CAPTION_UNCERTAIN_ERROR;
    }
    persisted = db.prepare("UPDATE telegram_relay_outbox SET caption_edit_outcome=?,last_error=?,next_attempt_at=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
      .run(outcome, error, nextAttempt, claim.job.id, claim.job.lease_id).changes > 0;
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0,next_caption_at=MAX(next_caption_at,?) WHERE id='primary' AND caption_lease_id=?")
      .run(nextSend, claim.job.lease_id);
  });
  auditAccountCaptionEdit(outcome, claim.entities, result.attempted, waited, reason, persisted);
  return true;
}
type SourceEdit = {
  id: number; outbox_id: number; source_version: number; caption: string; caption_entities: string;
  baseline_caption: string; baseline_entities: string; lease_id: string; lease_until: number; preflight_waits: number;
};
let sourceCaptionAuditBudget = 5;
/** Source revisions use their own one-shot edit records; old formatting repair terminals stay intact. */
type FreshCaptionSource = { outboxId: number; sourceVersion: number; verifiedAt: number;
  watchStartedAt: number };
async function applyRelaySourceCaptionOnce(token: string, identity: number, snapshot: RelaySettings, clock: () => number,
  focus?: FreshCaptionSource): Promise<boolean> {
  const db = getSqlite();
  if (snapshot.relay_caption_watch_enabled !== 1) return false;
  if (snapshot.relay_caption_serial_enabled === 1 && !focus) return false;
  if (db.prepare("SELECT 1 FROM telegram_relay_source_edits WHERE status='pending' AND next_attempt_at<=? AND (?=0 OR outbox_id=?) LIMIT 1").get(clock(), focus?.outboxId || 0, focus?.outboxId || 0)
    && !await captionTargetWindow(token, snapshot, identity, clock)) return false;
  const claim = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.relay_caption_watch_enabled !== 1 || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const now = clock(), runtime = synchronize(db, current, identity, now);
    if (focus && (now < focus.verifiedAt || now - focus.verifiedAt > 60_000)) return null;
    if (focus && !isCaptionWatchFocusCurrent(db, focus.outboxId, focus.sourceVersion, focus.watchStartedAt, now)) return null;
    db.prepare(`UPDATE telegram_relay_source_edits SET status='uncertain',outcome='account_uncertain',last_error=?,lease_id='',lease_until=0
      WHERE status='attempting' AND lease_until<=?`).run(SOURCE_CAPTION_ERROR, now);
    db.prepare(`UPDATE telegram_relay_outbox SET last_error=? WHERE EXISTS(SELECT 1 FROM telegram_relay_source_edits e
      WHERE e.outbox_id=telegram_relay_outbox.id AND e.source_version=telegram_relay_outbox.source_version
      AND e.status='uncertain' AND e.last_error<>'')`).run(SOURCE_CAPTION_ERROR);
    db.prepare(`UPDATE telegram_relay_outbox SET caption_edit_outcome='source_superseded'
      WHERE caption_edit_outcome IN ('attempting','account_attempting','account_rechecking') AND lease_until<=?
      AND (source_content_hash LIKE 'invalid:%' OR EXISTS(SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=telegram_relay_outbox.id))`).run(now);
    db.prepare(`UPDATE telegram_relay_source_edits SET status='superseded',outcome='superseded'
      WHERE status='pending' AND NOT EXISTS(SELECT 1 FROM telegram_relay_outbox o WHERE o.id=outbox_id
        AND o.revision=? AND o.source_version=telegram_relay_source_edits.source_version
        AND o.status IN ('sent','sending','pending'))`).run(current.relay_revision);
    if (runtime.ready_until <= now || runtime.target_chat_id >= 0 || runtime.caption_lease_until > now || runtime.next_caption_at > now) return null;
    const edit = db.prepare(`SELECT e.* FROM telegram_relay_source_edits e JOIN telegram_relay_outbox o ON o.id=e.outbox_id
      WHERE e.status='pending' AND e.next_attempt_at<=? AND o.status='sent' AND o.message_id>0 AND o.origin='account' AND o.source_selected_at>0
      AND o.revision=? AND o.source_version=e.source_version AND (?=0 OR (o.id=? AND o.source_version=?))
      ORDER BY e.id LIMIT 1`).get(now, current.relay_revision, focus?.outboxId || 0, focus?.outboxId || 0, focus?.sourceVersion ?? -1) as SourceEdit | undefined;
    if (!edit) return null;
    const job = db.prepare("SELECT * FROM telegram_relay_outbox WHERE id=?").get(edit.outbox_id) as RelayJob;
    const entities = storedCaptionEntities({ ...job, caption: edit.caption, caption_entities: edit.caption_entities });
    const baselineEntities = storedCaptionEntities(job);
    if (!entities || !baselineEntities || job.source_chat_id === runtime.target_chat_id
      || !sourceAllowed(db, job)) {
      db.prepare("UPDATE telegram_relay_source_edits SET status='failed',outcome='invalid',last_error=? WHERE id=?").run(SOURCE_CAPTION_ERROR, edit.id);
      db.prepare("UPDATE telegram_relay_outbox SET last_error=? WHERE id=?").run(SOURCE_CAPTION_ERROR, job.id);
      return { invalid: true as const };
    }
    const leaseId = randomUUID();
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id=?,caption_lease_until=?,next_caption_at=? WHERE id='primary'")
      .run(leaseId, now + LEASE_MS, now + SEND_MS);
    // The baseline becomes immutable when claimed, after any preceding revision's readback settled.
    db.prepare(`UPDATE telegram_relay_source_edits SET status='attempting',outcome='account_attempting',attempted_at=?,
      baseline_caption=?,baseline_entities=?,lease_id=?,lease_until=? WHERE id=? AND status='pending'`)
      .run(now, job.caption, job.caption_entities, leaseId, now + LEASE_MS, edit.id);
    db.prepare("UPDATE telegram_relay_outbox SET lease_id=?,lease_until=? WHERE id=?").run(leaseId, now + LEASE_MS, job.id);
    return { job, edit: { ...edit, baseline_caption: job.caption, baseline_entities: job.caption_entities, lease_id: leaseId },
      settings: current, targetChatId: runtime.target_chat_id, entities, baselineEntities };
  });
  if (!claim) return false;
  if ("invalid" in claim) return true;
  let result: { state: string; attempted: boolean; outcome: string; retryAt?: number | null };
  try {
    const { editVerifiedRelayCaptionWithAccount } = await import("./telegram-account");
    result = await editVerifiedRelayCaptionWithAccount({ targetChatId: claim.targetChatId, relayRevision: claim.settings.relay_revision,
      messageId: claim.job.message_id!, caption: claim.edit.caption, captionEntities: claim.entities,
      ...(focus?.watchStartedAt !== undefined ? { window: { outboxId: focus.outboxId, sourceVersion: focus.sourceVersion, startedAt: focus.watchStartedAt } } : {}),
      sourceEdit: { id: claim.edit.id, version: claim.edit.source_version, leaseId: claim.edit.lease_id,
        expectedCaption: claim.edit.baseline_caption, expectedCaptionEntities: claim.baselineEntities } });
  } catch { result = { state: "unavailable", attempted: true, outcome: "uncertain" }; }
  let persisted = false, loggedOutcome = "lease_lost";
  transaction(db, () => {
    const now = clock(), latest = settings(db), runtime = state(db);
    const active = db.prepare("SELECT 1 FROM telegram_relay_source_edits WHERE id=? AND status='attempting' AND lease_id=? AND lease_until>?")
      .get(claim.edit.id, claim.edit.lease_id, now);
    if (!active || runtime.caption_lease_id !== claim.edit.lease_id || runtime.caption_lease_until <= now) return;
    const currentJob = db.prepare("SELECT * FROM telegram_relay_outbox WHERE id=?").get(claim.job.id) as RelayJob | undefined;
    const valid = enabled(latest) && latest.relay_revision === claim.settings.relay_revision
      && latest.token_ciphertext === claim.settings.token_ciphertext && runtime.target_chat_id === claim.targetChatId
      && currentJob?.status === "sent" && currentJob.message_id === claim.job.message_id && currentJob.revision === claim.job.revision
      && currentJob.caption === claim.edit.baseline_caption && currentJob.caption_entities === claim.edit.baseline_entities
      && sourceAllowed(db, claim.job);
    const preserved = valid && result.outcome === "preserved";
    // A preflight that never submitted an edit remains safe to retry. Persist
    // Telegram's wait deadline instead of exhausting a one-shot edit budget.
    const rejectedBeforeAcceptance = valid && result.attempted && result.outcome === "rejected";
    const waiting = valid && (!result.attempted && ["busy", "backoff", "unavailable"].includes(result.state) || rejectedBeforeAcceptance);
    const status = preserved ? "confirmed" : waiting ? "pending" : result.attempted ? "uncertain" : "failed";
    const outcome = preserved ? "account_preserved" : waiting ? "account_waiting" : result.attempted ? "account_uncertain" : "account_invalid";
    loggedOutcome = outcome;
    const retryAt = Number.isSafeInteger(result.retryAt) && Number(result.retryAt) > now ? Number(result.retryAt)
      : now + Math.min(300_000, 5000 * 2 ** Math.min(claim.edit.preflight_waits, 6));
    db.prepare(`UPDATE telegram_relay_source_edits SET status=?,outcome=?,last_error=?,lease_id='',lease_until=0,
      next_attempt_at=?,preflight_waits=preflight_waits+? WHERE id=? AND lease_id=?`)
      .run(status, outcome, preserved ? "" : SOURCE_CAPTION_ERROR, retryAt, Number(waiting), claim.edit.id, claim.edit.lease_id);
    persisted = true;
    if (preserved) {
      const needsButtons = Boolean(claim.job.media_group_id && !claim.job.caption && claim.edit.caption);
      db.prepare(`UPDATE telegram_relay_outbox SET caption=?,caption_entities=?,
        last_error=CASE WHEN source_version=? THEN ? ELSE last_error END,
        caption_edit_outcome=CASE WHEN ? THEN 'album_buttons_due' ELSE caption_edit_outcome END,
        caption_edit_attempted_at=CASE WHEN ? THEN 0 ELSE caption_edit_attempted_at END,lease_id='',lease_until=0
        WHERE id=? AND lease_id=?`).run(claim.edit.caption, claim.edit.caption_entities, claim.edit.source_version,
          needsButtons ? CAPTION_BUTTONS_CHANGED_ERROR : "", Number(needsButtons), Number(needsButtons), claim.job.id, claim.edit.lease_id);
    }
    else if (waiting) db.prepare("UPDATE telegram_relay_outbox SET lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
      .run(claim.job.id, claim.edit.lease_id);
    else db.prepare("UPDATE telegram_relay_outbox SET last_error=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
      .run(SOURCE_CAPTION_ERROR, claim.job.id, claim.edit.lease_id);
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0,next_caption_at=MAX(next_caption_at,?) WHERE id='primary' AND caption_lease_id=?")
      .run(now + SEND_MS, claim.edit.lease_id);
  });
  if (loggedOutcome !== "account_preserved" || sourceCaptionAuditBudget-- > 0) console.info("Telegram relay source caption edit check.", JSON.stringify({ outcome: loggedOutcome, attempted: result.attempted,
    persisted, formattingVerified: loggedOutcome === "account_preserved", expectedCustomEmoji: claim.entities.filter(entity => entity.type === "custom_emoji").length }));
  return true;
}
let successfulEmojiAuditBudget = 5;
function auditEmojiDelivery(expected: RelayCaptionEntity[], actual: unknown, outcome: "preserved" | "changed" | "rejected" | "uncertain") {
  const custom = expected.filter(entity => entity.type === "custom_emoji");
  if (!custom.length) return;
  if (outcome === "preserved") {
    if (successfulEmojiAuditBudget <= 0) return;
    successfulEmojiAuditBudget--;
  }
  const returned = Array.isArray(actual) ? actual.filter(entity => entity && typeof entity === "object" && entity.type === "custom_emoji") : [];
  console.info("Telegram relay emoji delivery check.", JSON.stringify({
    outcome, expectedCustomEmoji: custom.length, expectedNegativeCustomEmoji: custom.filter(entity => entity.custom_emoji_id?.startsWith("-")).length,
    returnedCustomEmoji: returned.length, returnedNegativeCustomEmoji: returned.filter(entity => typeof entity.custom_emoji_id === "string" && entity.custom_emoji_id.startsWith("-")).length,
  }));
}

const captionWatchWorkAt = new WeakMap<DatabaseSync, number>();
let captionWatchAuditAt = 0;
const WATCH_WAIT_ERROR = "文案一致检查暂时无法完成，将按设定继续检查。";
const WATCH_MISMATCH_ERROR = "目标文案、格式或 Emoji 与来源不一致，请检查账号编辑权限；媒体不会重复发送。";
const WATCH_UNCERTAIN_ERROR = "文案编辑结果待确认，系统继续只读核验；不会重复提交未知编辑或重新发送媒体。";
/** One bounded check per ten seconds leaves work slots for receive and media dispatch. */
async function observeTelegramRelayCaptionOnce(token: string, identity: number, snapshot: RelaySettings, clock: () => number,
  focus?: FreshCaptionSource): Promise<boolean> {
  const db = getSqlite(), now = clock();
  if (snapshot.relay_caption_watch_enabled !== 1 || (captionWatchWorkAt.get(db) || 0) > now) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telegram_personal_account'").get()) return false;
  if (!db.prepare(`SELECT 1 FROM telegram_relay_outbox WHERE origin='account' AND source_selected_at>0 AND status='sent' AND revision=? AND message_id>0
    AND (?=1 OR caption_watch_next_at<=?) AND source_content_hash NOT LIKE 'invalid:%'
    AND (?=0 OR (id=? AND source_version=?)) LIMIT 1`).get(snapshot.relay_revision, Number(Boolean(focus)), now,
      focus?.outboxId || 0, focus?.outboxId || 0, focus?.sourceVersion ?? -1)) return false;
  if (!db.prepare("SELECT 1 FROM telegram_personal_account WHERE id='primary' AND stage='connected' AND lease_until<=? AND next_attempt_at<=?").get(now, now)) return false;
  if (!await captionTargetWindow(token, snapshot, identity, clock)) return false;
  const claim = transaction(db, () => {
    const current = settings(db), at = clock();
    if (!enabled(current) || current.relay_caption_watch_enabled !== 1 || current.token_ciphertext !== snapshot.token_ciphertext
      || current.relay_revision !== snapshot.relay_revision) return null;
    if (focus && (at < focus.verifiedAt || at - focus.verifiedAt > 60_000)) return null;
    if (focus && !isCaptionWatchFocusCurrent(db, focus.outboxId, focus.sourceVersion, focus.watchStartedAt, at)) return null;
    const runtime = synchronize(db, current, identity, at);
    if (runtime.ready_until <= at || runtime.target_chat_id >= 0 || runtime.caption_lease_until > at || runtime.next_caption_at > at) return null;
    db.prepare(`UPDATE telegram_relay_outbox SET caption_watch_outcome='waiting',caption_watch_last_error=?,lease_id='',lease_until=0
      WHERE caption_watch_outcome='checking' AND lease_until<=?`).run(WATCH_WAIT_ERROR, at);
    const job = db.prepare(`SELECT o.* FROM telegram_relay_outbox o WHERE o.status='sent' AND o.message_id>0 AND (o.caption<>'' OR o.source_version>0)
      AND o.revision=? AND o.source_chat_id<>? AND o.source_content_hash NOT LIKE 'invalid:%'
      AND (?=1 OR o.caption_watch_next_at<=?) AND o.lease_until<=?
      AND (?=0 OR (o.id=? AND o.source_version=?))
      AND NOT EXISTS(SELECT 1 FROM telegram_relay_source_edits e WHERE e.outbox_id=o.id
        AND e.source_version=o.source_version AND e.status IN ('pending','attempting'))
      AND o.origin='account' AND o.source_selected_at>0 AND EXISTS(SELECT 1 FROM telegram_personal_account a
        JOIN telegram_personal_sources s JOIN telegram_personal_source_posts w
        WHERE a.id='primary' AND a.stage='connected' AND a.session_ciphertext<>'' AND a.generation=o.account_generation
        AND s.chat_id=o.source_chat_id AND s.selected=1 AND s.joined=1 AND s.blocked=0 AND s.selected_at=o.source_selected_at AND s.selected_at<=o.queued_at
        AND w.source_chat_id=o.source_chat_id AND w.source_message_id=o.source_message_id
        AND w.account_generation=o.account_generation AND w.relay_revision=o.revision AND w.selected_at=s.selected_at)
      ORDER BY o.caption_watch_checked_at,o.id LIMIT 1`).get(current.relay_revision, runtime.target_chat_id,
        Number(Boolean(focus)), at, at, focus?.outboxId || 0, focus?.outboxId || 0, focus?.sourceVersion ?? -1) as RelayJob | undefined;
    if (!job) return null;
    const source = db.prepare(`SELECT id,status,caption,caption_entities FROM telegram_relay_source_edits
      WHERE outbox_id=? AND source_version=? AND outcome<>'applied_before_send' ORDER BY id DESC LIMIT 1`)
      .get(job.id, job.source_version) as { id: number; status: string; caption: string; caption_entities: string } | undefined;
    const desired = source ? { ...job, caption: source.caption, caption_entities: source.caption_entities } : job;
    const entities = storedCaptionEntities(desired);
    if (!entities) {
      db.prepare(`UPDATE telegram_relay_outbox SET caption_watch_outcome='waiting',caption_watch_last_error=?,
        caption_watch_next_at=?,caption_watch_source_version=? WHERE id=?`).run(CAPTION_DATA_ERROR, at + 300_000, job.source_version, job.id);
      return null;
    }
    const leaseId = randomUUID();
    db.prepare(`UPDATE telegram_relay_outbox SET caption_watch_outcome='checking',caption_watch_source_version=?,lease_id=?,lease_until=?
      WHERE id=? AND status='sent' AND lease_until<=?`).run(job.source_version, leaseId, at + LEASE_MS, job.id, at);
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id=?,caption_lease_until=?,next_caption_at=? WHERE id='primary'")
      .run(leaseId, at + LEASE_MS, at + SEND_MS);
    const previousVerified = job.caption_watch_outcome === "consistent" && job.caption_watch_source_version === job.source_version;
    const uncertain = !previousVerified && (source?.status === "uncertain" || /uncertain|attempting|rechecking/.test(job.caption_edit_outcome))
      || job.caption_watch_edit_attempted_at > 0;
    return { settings: current, job, source, desired, entities, targetChatId: runtime.target_chat_id, leaseId, allowRepair: !uncertain };
  });
  if (!claim) return false;
  captionWatchWorkAt.set(db, clock() + 10_000);
  let result: { state: string; attempted: boolean; outcome: string; retryAt?: number; reason?: string };
  try {
    const { observeVerifiedRelayCaptionWithAccount } = await import("./telegram-account");
    result = await observeVerifiedRelayCaptionWithAccount({ targetChatId: claim.targetChatId, relayRevision: claim.settings.relay_revision,
      messageId: claim.job.message_id!, caption: claim.desired.caption, captionEntities: claim.entities,
      ...(focus?.watchStartedAt !== undefined ? { window: { outboxId: focus.outboxId, sourceVersion: focus.sourceVersion, startedAt: focus.watchStartedAt } } : {}),
      watch: { leaseId: claim.leaseId, sourceVersion: claim.job.source_version, sourceEditId: claim.source?.id, allowRepair: claim.allowRepair } });
  } catch { result = { state: "unavailable", attempted: false, outcome: "unavailable" }; }
  const persisted = transaction(db, () => {
    const at = clock(), latest = settings(db), runtime = state(db);
    const job = db.prepare("SELECT * FROM telegram_relay_outbox WHERE id=?").get(claim.job.id) as RelayJob | undefined;
    if (!job || job.status !== "sent" || job.message_id !== claim.job.message_id || job.lease_id !== claim.leaseId
      || job.lease_until <= at || runtime.caption_lease_id !== claim.leaseId || runtime.caption_lease_until <= at) return false;
    const valid = enabled(latest) && latest.relay_caption_watch_enabled === 1 && latest.relay_revision === claim.settings.relay_revision
      && latest.token_ciphertext === claim.settings.token_ciphertext && runtime.target_chat_id === claim.targetChatId
      && job.source_version === claim.job.source_version && job.caption === claim.job.caption && job.caption_entities === claim.job.caption_entities
      && (!focus || at >= focus.verifiedAt && at - focus.verifiedAt <= 100_000)
      && sourceAllowed(db, job);
    const consistent = valid && result.outcome === "preserved";
    // The helper distinguishes an explicit RPC rejection before acceptance
    // from a timeout or an unsuccessful readback after an accepted edit.
    const rejectedBeforeAcceptance = valid && result.attempted && result.outcome === "rejected";
    const observedMismatch = result.outcome === "changed" || result.reason === "watch_readonly" || result.reason === "buttons_mismatch";
    const waiting = !valid || !consistent && !observedMismatch;
    const outcome = consistent ? "consistent" : waiting ? "waiting" : "mismatch";
    const error = consistent ? "" : !rejectedBeforeAcceptance && (job.caption_watch_edit_attempted_at > 0 || result.attempted
      || claim.source?.status === "uncertain" || !claim.allowRepair) ? WATCH_UNCERTAIN_ERROR
      : focus ? captionWatchReasonMessage(result.reason || result.state) : waiting ? WATCH_WAIT_ERROR : WATCH_MISMATCH_ERROR;
    const interval = focus ? 60_000 : [30, 60, 180, 300].includes(latest?.relay_caption_watch_interval_seconds || 0)
      ? Number(latest?.relay_caption_watch_interval_seconds) * 1000 : 30_000;
    const retryAt = Number.isSafeInteger(result.retryAt) && Number(result.retryAt) > at ? Number(result.retryAt) : at + interval;
    db.prepare(`UPDATE telegram_relay_outbox SET caption_watch_outcome=?,caption_watch_last_error=?,
      caption_watch_checked_at=?,caption_watch_next_at=?,caption_watch_source_version=?,caption_watch_edit_attempted_at=?,lease_id='',lease_until=0
      WHERE id=? AND lease_id=?`).run(outcome, error, valid && result.state === "ok" ? at : job.caption_watch_checked_at,
      consistent ? at + interval : Math.max(at + 5000, retryAt), claim.job.source_version,
      consistent || rejectedBeforeAcceptance ? 0 : job.caption_watch_edit_attempted_at, job.id, claim.leaseId);
    if (consistent) db.prepare(`UPDATE telegram_relay_outbox SET caption=?,caption_entities=?,last_error=''
      WHERE id=? AND source_version=?`).run(claim.desired.caption, claim.desired.caption_entities, job.id, claim.job.source_version);
    if (consistent && claim.source) db.prepare(`UPDATE telegram_relay_source_edits SET status='confirmed',outcome='account_readback_preserved',last_error=''
      WHERE id=? AND source_version=? AND status IN ('uncertain','failed')`).run(claim.source.id, claim.job.source_version);
    db.prepare("UPDATE telegram_relay_state SET caption_lease_id='',caption_lease_until=0,next_caption_at=MAX(next_caption_at,?) WHERE id='primary' AND caption_lease_id=?")
      .run(at + SEND_MS, claim.leaseId);
    return true;
  });
  // The cooldown starts after potentially slow Telegram reads, reserving the
  // following work slots for newly queued media and source ingestion.
  captionWatchWorkAt.set(db, clock() + 10_000);
  if (persisted && focus) {
    if (!completeCaptionWatchFocus(db, focus.outboxId, focus.sourceVersion, clock())) {
      const next = db.prepare("SELECT caption_watch_next_at FROM telegram_relay_outbox WHERE id=?").get(focus.outboxId) as { caption_watch_next_at: number } | undefined;
      const reason = result.state === "backoff" ? "backoff" : !claim.allowRepair || result.attempted && result.outcome !== "rejected" ? "uncertain"
        : result.reason === "target_unqualified" || result.reason === "account_unqualified" ? "permission"
        : result.outcome === "changed" ? "mismatch" : result.state === "busy" ? "busy" : "waiting";
      deferCaptionWatchFocus(db, focus.outboxId, Math.max(clock() + 10_000, next?.caption_watch_next_at || 0), reason, focus.sourceVersion);
    }
  }
  if (result.outcome !== "preserved" || clock() - captionWatchAuditAt >= 60_000) {
    captionWatchAuditAt = clock();
    console.info("Telegram relay caption observation.", JSON.stringify({ outcome: result.outcome, state: result.state,
      attempted: result.attempted, persisted, reason: result.outcome === "preserved" ? "verified" : safeCaptionWatchReason(result.reason || result.state), expectedCustomEmoji: claim.entities.filter(entity => entity.type === "custom_emoji").length,
      status: relayCaptionWatchStatus(db) }));
  }
  return true;
}

/** Every due window gets fresh source evidence; an individual wait never holds other windows. */
async function processCaptionWatchWindow(token: string, identity: number, snapshot: RelaySettings, clock: () => number): Promise<boolean> {
  const db = getSqlite(), now = clock(), focus = captionWatchFocus(db, now);
  if (!focus || focus.retryAt > now || (captionWatchWorkAt.get(db) || 0) > now) return false;
  const active = db.prepare("SELECT * FROM telegram_relay_outbox WHERE id=? AND status='sent'").get(focus.outboxId) as RelayJob | undefined;
  if (!active || !sourceAllowed(db, active)) return false;
  if (active.lease_until > now) {
    // A per-message lease must not pin the selector while other windows are due.
    // This is separate from the shared account lease, whose early-release rule does not apply here.
    deferCaptionWatchFocus(db, focus.outboxId, active.lease_until, "waiting", focus.sourceVersion);
    return false;
  }
  captionWatchWorkAt.set(db, now + 10_000);
  let fresh: { state: string; sourceVersion?: number; verifiedAt?: number; retryAt?: number; reason?: string };
  try {
    const { refreshRelayCaptionSourceWithAccount } = await import("./telegram-account");
    const runtime = state(db);
    fresh = await refreshRelayCaptionSourceWithAccount({ outboxId: focus.outboxId, relayRevision: snapshot.relay_revision, targetChatId: runtime.target_chat_id,
      window: { outboxId: focus.outboxId, sourceVersion: focus.sourceVersion, startedAt: focus.currentStartedAt } });
  } catch { fresh = { state: "unavailable", reason: "unavailable" }; }
  const after = clock();
  if (fresh.state !== "ok" || !Number.isSafeInteger(fresh.sourceVersion) || !Number.isSafeInteger(fresh.verifiedAt)
    || Number(fresh.verifiedAt) > after || after - Number(fresh.verifiedAt) > 60_000) {
    const waitFloor = 10_000;
    const retryAt = Math.max(after + waitFloor, Number.isSafeInteger(fresh.retryAt) ? Number(fresh.retryAt) : after + 60_000);
    const reason = safeCaptionWatchReason(fresh.reason || fresh.state);
    db.prepare(`UPDATE telegram_relay_outbox SET caption_watch_outcome='waiting',caption_watch_last_error=?,caption_watch_next_at=?
      WHERE id=? AND status='sent' AND revision=? AND lease_until<=?`).run(captionWatchReasonMessage(reason), retryAt, focus.outboxId, snapshot.relay_revision, after);
    deferCaptionWatchFocus(db, focus.outboxId, retryAt, fresh.state === "backoff" ? "backoff" : fresh.state === "busy" ? "busy" : fresh.state === "waiting" ? "source_invalid" : "connection", focus.sourceVersion);
    captionWatchWorkAt.set(db, after + waitFloor);
    if (after - captionWatchAuditAt >= 60_000) {
      captionWatchAuditAt = after;
      console.info("Telegram relay caption source verification.", JSON.stringify({ state: fresh.state, reason, status: relayCaptionWatchStatus(db, after) }));
    }
    return true;
  }
  if (fresh.sourceVersion !== focus.sourceVersion
    || !isCaptionWatchFocusCurrent(db, focus.outboxId, focus.sourceVersion, focus.currentStartedAt, after)) return false;
  const verified: FreshCaptionSource = { outboxId: focus.outboxId, sourceVersion: Number(fresh.sourceVersion), verifiedAt: Number(fresh.verifiedAt),
    watchStartedAt: focus.currentStartedAt };
  if (await applyRelaySourceCaptionOnce(token, identity, snapshot, clock, verified)) {
    const edit = db.prepare("SELECT next_attempt_at FROM telegram_relay_source_edits WHERE outbox_id=? AND source_version=? AND status='pending'")
      .get(focus.outboxId, fresh.sourceVersion) as { next_attempt_at: number } | undefined;
    deferCaptionWatchFocus(db, focus.outboxId, Math.max(clock() + 10_000, edit?.next_attempt_at || 0), "source_pending", focus.sourceVersion);
    captionWatchWorkAt.set(db, clock() + 10_000);
    return true;
  }
  // The source read above owns its own short account lease. Let this target check use the released lease immediately.
  captionWatchWorkAt.delete(db);
  if (await observeTelegramRelayCaptionOnce(token, identity, snapshot, clock, verified)) return true;
  const pending = db.prepare("SELECT next_attempt_at FROM telegram_relay_source_edits WHERE outbox_id=? AND source_version=? AND status='pending'")
    .get(focus.outboxId, fresh.sourceVersion) as { next_attempt_at: number } | undefined;
  deferCaptionWatchFocus(db, focus.outboxId, Math.max(clock() + 10_000, pending?.next_attempt_at || clock() + 60_000), pending ? "source_pending" : "waiting", focus.sourceVersion);
  captionWatchWorkAt.set(db, clock() + 10_000);
  return false;
}

async function checkRelayCaptionsOnce(token: string, identity: number, snapshot: RelaySettings, clock: () => number) {
  if (snapshot.relay_caption_serial_enabled === 1 && snapshot.relay_caption_watch_enabled === 1) {
    await processCaptionWatchWindow(token, identity, snapshot, clock);
  } else {
    if (await applyRelaySourceCaptionOnce(token, identity, snapshot, clock)) return;
    if (await recheckTelegramRelayCaptionWithAccountOnce(identity, snapshot, clock)) return;
    if (await repairTelegramRelayCaptionWithAccountOnce(identity, snapshot, clock)) return;
    if (await repairTelegramRelayCaptionOnce(token, identity, snapshot, clock)) return;
    await observeTelegramRelayCaptionOnce(token, identity, snapshot, clock);
  }
}

export async function deliverTelegramRelayOnce(decryptToken: DecryptToken, clock = Date.now, work: "media" | "captions" | "both" = "both") {
  const db = getSqlite();
  const snapshot = settings(db);
  if (!enabled(snapshot)) {
    if (work !== "captions") transaction(db, () => cancelRelayPending(db, clock()));
    return;
  }
  let token = "";
  try { token = decryptToken(snapshot.token_ciphertext); } catch { /* Keep credentials private. */ }
  const identity = botId(token);
  if (!token || !identity) return;
  if (work === "captions") return checkRelayCaptionsOnce(token, identity, snapshot, clock);
  const batch = transaction(db, () => {
    const current = settings(db);
    if (!enabled(current) || current.token_ciphertext !== snapshot.token_ciphertext) return null;
    const runtime = synchronize(db, current, identity, clock());
    const now = clock();
    // A send that safely returned to pending has not submitted media. Fold its
    // latest source caption into that same delivery rather than creating a copy.
    const pendingRevisions = db.prepare(`SELECT e.id,e.caption,e.caption_entities,e.outbox_id FROM telegram_relay_source_edits e
      JOIN telegram_relay_outbox o ON o.id=e.outbox_id WHERE e.status='pending' AND o.status='pending'
      AND o.source_version=e.source_version AND o.revision=? LIMIT 128`).all(current.relay_revision) as {
        id: number; caption: string; caption_entities: string; outbox_id: number }[];
    for (const edit of pendingRevisions) {
      db.prepare("UPDATE telegram_relay_outbox SET caption=?,caption_entities=? WHERE id=? AND status='pending'")
        .run(edit.caption, edit.caption_entities, edit.outbox_id);
      db.prepare("UPDATE telegram_relay_source_edits SET status='superseded',outcome='applied_before_send' WHERE id=? AND status='pending'").run(edit.id);
    }
    const expired = db.prepare("SELECT id,origin,media_kind,file_unique_id FROM telegram_relay_outbox WHERE status='sending' AND lease_until<=?")
      .all(now) as MediaReference[];
    for (const job of expired) retainMediaDay(db, job.id, relayDayKey(now), jobMediaKeys(db, job));
    db.prepare(`UPDATE telegram_relay_outbox SET status='unknown',last_error=?,lease_id='',lease_until=0,media_bytes=NULL
      WHERE status='sending' AND lease_until<=?`).run(UNCERTAIN, now);
    db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',lease_id='',lease_until=0,media_bytes=NULL
      WHERE status='pending' AND (origin<>'account' OR source_selected_at<=0 OR revision<>? OR source_chat_id=?)`).run(current.relay_revision, runtime.target_chat_id);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telegram_personal_account'").get()) {
      db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',media_bytes=NULL WHERE status='pending' AND origin='account'
        AND NOT EXISTS(SELECT 1 FROM telegram_personal_account a JOIN telegram_personal_sources s
          WHERE a.id='primary' AND a.stage='connected' AND a.session_ciphertext<>'' AND a.generation=account_generation
            AND s.chat_id=source_chat_id AND s.selected=1 AND s.joined=1 AND s.blocked=0 AND s.selected_at=source_selected_at AND s.selected_at<=queued_at)`).run();
    }
    // Release bytes for an abandoned partial download even if the source post disappeared or the process restarted.
    db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',last_error=?,media_bytes=NULL
      WHERE status='pending' AND next_attempt_at=? AND queued_at<?`).run(ALBUM_ERROR, STAGED_ALBUM, now - CAPTION_EDIT_WINDOW_MS);
    const brandedCandidates = db.prepare(`SELECT id,caption FROM telegram_relay_outbox
      WHERE status='pending' AND revision=? AND instr(caption,'365FreeBonus X ')>0`).all(current.relay_revision) as { id: number; caption: string }[];
    for (const candidate of brandedCandidates) {
      if (!isGeneratedGameTipsCaption(candidate.caption)) continue;
      db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',last_error=?,lease_id='',lease_until=0,media_bytes=NULL
        WHERE id=? AND status='pending'`).run(GAME_TIPS_RELAY_SKIP, candidate.id);
    }
    if (runtime.ready_until <= now || runtime.target_chat_id >= 0 || runtime.send_lease_until > now || runtime.next_send_at > now) return null;
    // Read sizes and metadata only. The transport reads the selected bytes when it writes each attachment.
    const first = db.prepare(`SELECT ${dispatchColumns} FROM telegram_relay_outbox WHERE status='pending' AND origin='account' AND source_selected_at>0
      AND revision=? AND next_attempt_at<=? AND source_content_hash NOT LIKE 'invalid:%'
      ORDER BY next_attempt_at,id LIMIT 1`).get(current.relay_revision, now) as DispatchJob | undefined;
    if (!first) return null;
    const group = first.media_group_id ? db.prepare(`SELECT ${dispatchColumns} FROM telegram_relay_outbox WHERE ${albumScope}
      AND status='pending' ORDER BY source_message_id LIMIT 11`).all(first.source_chat_id, first.media_group_id, first.account_generation,
        first.source_selected_at, first.revision) as DispatchJob[] : [first];
    if (group.some(job => job.next_attempt_at > now || job.source_content_hash.startsWith("invalid:"))) {
      db.prepare("UPDATE telegram_relay_outbox SET next_attempt_at=? WHERE id=?").run(now + 5_000, first.id);
      return null;
    }
    const expected = JSON.stringify(group.map(job => job.source_message_id));
    if (group.length > 10 || group.some(job => job.album_source_ids && job.album_source_ids !== expected) || !group.some(job => job.caption.trim())) {
      db.prepare(`UPDATE telegram_relay_outbox SET status='failed',last_error=?,media_bytes=NULL WHERE ${albumScope} AND status='pending'`)
        .run(ALBUM_ERROR, first.source_chat_id, first.media_group_id, first.account_generation, first.source_selected_at, first.revision);
      return null;
    }
    const leaseId = randomUUID(), until = now + (group.length > 1 ? ALBUM_LEASE_MS : LEASE_MS);
    db.prepare("UPDATE telegram_relay_state SET send_lease_id=?,send_lease_until=?,next_send_at=? WHERE id='primary'")
      .run(leaseId, until, now + SEND_MS);
    const lock = db.prepare("UPDATE telegram_relay_outbox SET status='sending',attempts=attempts+1,lease_id=?,lease_until=? WHERE id=? AND status='pending'");
    return group.map(job => {
      lock.run(leaseId, until, job.id);
      return { settings: current, targetChatId: runtime.target_chat_id,
        job: { ...job, attempts: job.attempts + 1, lease_id: leaseId, lease_until: until } };
    });
  });
  if (!batch) {
    if (work === "both") await checkRelayCaptionsOnce(token, identity, snapshot, clock);
    return;
  }
  if (batch.length > 1) return deliverAlbum(db, token, batch, clock);
  const [claim] = batch;
  const captionEntities = storedCaptionEntities(claim.job);
  const preparedSafe = captionEntities && inspectRelayDelivery(claim.job.caption, captionEntities,
    { caption: claim.job.caption, caption_entities: captionEntities, reply_markup: { inline_keyboard: relayKeyboard() } }).linksSafe;
  if (!captionEntities || claim.job.caption.length > 1024 || !preparedSafe) {
    transaction(db, () => {
      const error = claim.job.caption.length > 1024 ? CAPTION_LIMIT_ERROR : !claim.job.caption_entities ? LEGACY_CAPTION_ERROR
        : !captionEntities ? CAPTION_DATA_ERROR : CAPTION_UNSAFE_LINKS_ERROR;
      if (ownsSend(db, claim, clock())) db.prepare("UPDATE telegram_relay_outbox SET status='failed',last_error=?,media_bytes=NULL,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
        .run(error, claim.job.id, claim.job.lease_id);
      db.prepare("UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0 WHERE id='primary' AND send_lease_id=?").run(claim.job.lease_id);
    });
    return;
  }
  if (!sendAllowed(db, claim, clock())) {
    transaction(db, () => {
      if (ownsSend(db, claim, clock())) db.prepare("UPDATE telegram_relay_outbox SET status='pending',attempts=MAX(0,attempts-1),lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
        .run(claim.job.id, claim.job.lease_id);
      db.prepare("UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0 WHERE id='primary' AND send_lease_id=?").run(claim.job.lease_id);
    });
    return;
  }
  // Only personally observed media bytes can be published.
  let uploadBytes: Buffer | null = readClaimedMedia(db, claim);
  if (!claim.job.media_prepared || !uploadBytes?.length) {
    transaction(db, () => {
      releaseUnsubmittedSend(db, claim);
      db.prepare("UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0 WHERE id='primary' AND send_lease_id=?").run(claim.job.lease_id);
    });
    return;
  }
  const videoMime = claim.job.mime_type && /^video\/[a-z0-9.+-]{1,80}$/i.test(claim.job.mime_type) ? claim.job.mime_type.toLowerCase() : "video/mp4";
  const videoAsFile = claim.job.media_kind === "video" && videoMime !== "video/mp4";
  const method = videoAsFile ? "sendDocument" : claim.job.media_kind === "photo" ? "sendPhoto" : claim.job.media_kind === "video" ? "sendVideo" : "sendAnimation";
  const parameters = { chat_id: claim.targetChatId, caption: claim.job.caption, caption_entities: captionEntities,
    reply_markup: { inline_keyboard: relayKeyboard() }, ...(claim.job.has_spoiler && !videoAsFile ? { has_spoiler: true } : {}),
    ...(method === "sendVideo" ? { supports_streaming: true } : {}) };
  const isGif = /^GIF8[79]a$/.test(uploadBytes.subarray(0, 6).toString("ascii"));
  const extension = ({ "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv" } as Record<string,string>)[videoMime] || "bin";
  const upload = { field: videoAsFile ? "document" as const : claim.job.media_kind,
    fileName: claim.job.media_kind === "photo" ? "photo.jpg" : claim.job.media_kind === "video" ? videoAsFile ? `video.${extension}` : "video.mp4" : isGif ? "animation.gif" : "animation.mp4",
    mime: claim.job.media_kind === "photo" ? "image/jpeg" : claim.job.media_kind === "video" ? videoMime : isGif ? "image/gif" : "video/mp4", bytes: uploadBytes };
  // Claim the actual dispatch day even for already prepared media. Temporarily
  // reserve the following day if this bounded request can cross midnight, so an
  // in-flight or interrupted request cannot race a newly received copy.
  const reserved = transaction(db, () => {
    if (!sendAllowed(db, claim, clock())) {
      releaseUnsubmittedSend(db, claim);
      db.prepare("UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0 WHERE id='primary' AND send_lease_id=?").run(claim.job.lease_id);
      return false;
    }
    const at = clock(), days = [...new Set([relayDayKey(at), relayDayKey(at + LEASE_MS)])];
    const keys = jobMediaKeys(db, claim.job);
    for (const day of days) if (!registerMedia(db, claim.job.id, day, keys)) {
      db.prepare("UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0 WHERE id='primary' AND send_lease_id=?")
        .run(claim.job.lease_id);
      return false;
    }
    return true;
  });
  if (!reserved) return;
  const reply = await telegramRequest(token, method, parameters, upload).catch(() => null);
  uploadBytes = null;
  transaction(db, () => {
    const nextSend = finishRelayMember(db, claim, captionEntities, reply, clock());
    releaseSendLease(db, claim, nextSend);
  });
}

function releaseSendLease(db: DatabaseSync, claim: SendClaim, next: number) {
  db.prepare(`UPDATE telegram_relay_state SET send_lease_id='',send_lease_until=0,next_send_at=MAX(next_send_at,?)
    WHERE id='primary' AND send_lease_id=?`).run(next, claim.job.lease_id);
}
function readClaimedMedia(db: DatabaseSync, claim: DispatchClaim) {
  const row = db.prepare("SELECT media_bytes FROM telegram_relay_outbox WHERE id=? AND status='sending' AND lease_id=?")
    .get(claim.job.id, claim.job.lease_id) as { media_bytes: Uint8Array | null } | undefined;
  const bytes = row?.media_bytes;
  return bytes?.length === claim.job.byte_length && bytes.length ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
}

async function deliverAlbum(db: DatabaseSync, token: string, batch: DispatchClaim[], clock: () => number) {
  const first = batch[0], entities = batch.map(({ job }) => storedCaptionEntities(job));
  const media = batch.map((claim, i) => ({
    kind: claim.job.media_kind === "video" ? "video" as const : "photo" as const,
    mime: claim.job.media_kind === "video" ? claim.job.mime_type || "video/mp4" : "image/jpeg",
    caption: claim.job.caption, entities: entities[i] || [], spoiler: Boolean(claim.job.has_spoiler),
    byteLength: claim.job.byte_length, readBytes() {
      const bytes = readClaimedMedia(db, claim);
      if (!bytes) throw new Error("Telegram album attachment is unavailable.");
      return bytes;
    },
  }));
  const documents = relayAlbumUsesDocuments(media);
  const reserved = transaction(db, () => {
    const at = clock();
    if (!batch.every(claim => sendAllowed(db, claim, at))) {
      for (const claim of batch) if (ownsSend(db, claim, at)) db.prepare(`UPDATE telegram_relay_outbox SET status='pending',
        attempts=MAX(0,attempts-1),lease_id='',lease_until=0 WHERE id=? AND lease_id=?`).run(claim.job.id, claim.job.lease_id);
      releaseSendLease(db, first, at);
      return false;
    }
    // Every member must remain safe to submit together. A queued invalid member never becomes a partial album.
    const invalid = batch.some(({ job }, i) => job.media_kind === "animation" || !job.media_prepared || !job.byte_length ||
      !entities[i] || job.caption.length > 1024 || job.caption && !inspectRelayDelivery(job.caption, media[i].entities,
        { caption: job.caption, caption_entities: media[i].entities, reply_markup: { inline_keyboard: relayKeyboard() } }).linksSafe ||
      (documents && media[i].spoiler));
    if (invalid) {
      db.prepare("UPDATE telegram_relay_outbox SET status='failed',last_error=?,media_bytes=NULL,lease_id='',lease_until=0 WHERE lease_id=? AND status='sending'")
        .run(ALBUM_ERROR, first.job.lease_id);
      releaseSendLease(db, first, at);
      return false;
    }
    const days = new Set([relayDayKey(at), relayDayKey(first.job.lease_until)]);
    let duplicate = false;
    for (const claim of batch) {
      const keys = jobMediaKeys(db, claim.job);
      for (const day of days) if (!registerMedia(db, claim.job.id, day, keys)) { duplicate = true; break; }
    }
    if (duplicate) {
      // The group became incomplete across a day boundary. Do not send its remaining members separately.
      db.prepare(`UPDATE telegram_relay_outbox SET status='cancelled',last_error=?,media_bytes=NULL,lease_id='',lease_until=0
        WHERE lease_id=? AND status='sending'`).run(ALBUM_ERROR, first.job.lease_id);
      releaseSendLease(db, first, at);
      return false;
    }
    return true;
  });
  if (!reserved) return;
  const response = await telegramRelayAlbumRequest(token, first.targetChatId, media).catch(() => null);
  let confirmed: Record<string, unknown>[] | undefined;
  if (response?.ok && response.result.length === batch.length) {
    const results = response.result;
    const groupId = results[0]?.media_group_id;
    if (typeof groupId === "string" && groupId && results.every((message, i) =>
      messageIdentityMatches(message, first.targetChatId) && message.media_group_id === groupId &&
      (i === 0 || Number(message.message_id) > Number(results[i - 1].message_id)) &&
      (documents ? !!message.document : media[i].kind === "photo" ? Array.isArray(message.photo) && message.photo.length > 0 : !!message.video))) {
      confirmed = results;
    }
  }
  transaction(db, () => {
    const at = clock();
    let nextSend = at + SEND_MS;
    for (const [i, claim] of batch.entries()) {
      const reply = confirmed ? { ok: true as const, result: confirmed[i] } : response && !response.ok ? response : null;
      nextSend = Math.max(nextSend, finishRelayMember(db, claim, media[i].entities, reply, at));
    }
    releaseSendLease(db, first, nextSend);
  });
}

function finishRelayMember(db: DatabaseSync, claim: SendClaim, captionEntities: RelayCaptionEntity[],
  reply: Awaited<ReturnType<typeof telegramRequest>>, now: number) {
  let nextSend = now + SEND_MS;
  const owned = ownsSend(db, claim, now);
  const rejected = reply && !reply.ok && reply.code >= 400 && reply.code < 500;
  if (!rejected) retainMediaDay(db, claim.job.id, relayDayKey(now), jobMediaKeys(db, claim.job));
  if (owned) {
    if (reply?.ok && typeof reply.result.message_id === "number" && Number.isSafeInteger(reply.result.message_id) && reply.result.message_id > 0) {
      const blankCompanion = !claim.job.caption && claim.job.media_group_id && !reply.result.caption && !reply.result.caption_entities;
      const warning = !messageIdentityMatches(reply.result, claim.targetChatId) ? CAPTION_REPLY_TARGET_ERROR
        : blankCompanion ? "" : deliveryWarning(claim.job.caption, captionEntities, reply.result);
      auditEmojiDelivery(captionEntities, reply.result.caption_entities, warning ? "changed" : "preserved");
      db.prepare(`UPDATE telegram_relay_outbox SET status='sent',sent_at=?,message_id=?,
        last_error=CASE WHEN source_content_hash LIKE 'invalid:%' THEN last_error ELSE ? END,
        lease_id='',lease_until=0 WHERE id=? AND lease_id=?`)
        .run(now, reply.result.message_id, warning, claim.job.id, claim.job.lease_id);
      if (claim.job.caption) registerCaptionWatchWindow(db, claim.job.id, now);
    } else {
      const code = reply && !reply.ok ? reply.code : 0;
      auditEmojiDelivery(captionEntities, undefined, code === 400 || code === 401 || code === 403 ? "rejected" : "uncertain");
      const retry = (code === 429 || code === 403) && claim.job.attempts < MAX_ATTEMPTS;
      if (code === 429 || code === 403) {
        const seconds = reply && !reply.ok ? reply.retryAfter : 0;
        nextSend = Math.min(Number.MAX_SAFE_INTEGER, now + Math.max(code === 403 ? VERIFY_MS : SEND_MS, seconds * 1_000, SEND_MS * 2 ** (claim.job.attempts - 1)));
        if (code === 429) db.prepare("UPDATE telegram_relay_state SET next_caption_at=MAX(next_caption_at,?) WHERE id='primary'").run(nextSend);
        const error = code === 403 ? TARGET_ERROR : "Telegram 正在限制图片转发频率，稍后重试。";
        db.prepare("UPDATE telegram_relay_outbox SET status=?,next_attempt_at=?,last_error=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
          .run(retry ? "pending" : "failed", nextSend, error, claim.job.id, claim.job.lease_id);
        if (code === 403) db.prepare("UPDATE telegram_relay_state SET ready_until=0,next_poll_at=MAX(next_poll_at,?),last_error=? WHERE id='primary'")
          .run(nextSend, TARGET_ERROR);
      } else {
        const status = code === 400 || code === 401 ? "failed" : "unknown";
        const error = code === 401 ? TOKEN_ERROR : code === 400
          ? captionEntities.some(entity => entity.type === "custom_emoji") ? CUSTOM_EMOJI_ERROR : "Telegram 拒绝图片转发，请检查目标群或频道权限和图片状态。" : UNCERTAIN;
        db.prepare("UPDATE telegram_relay_outbox SET status=?,last_error=?,lease_id='',lease_until=0 WHERE id=? AND lease_id=?")
          .run(status, error, claim.job.id, claim.job.lease_id);
        if (code === 401 || code === 400) db.prepare("UPDATE telegram_relay_state SET ready_until=0,next_poll_at=MAX(next_poll_at,?),last_error=? WHERE id='primary'")
          .run(now + (code === 401 ? VERIFY_MS : SEND_MS), error);
      }
    }
  }
  // A trusted success or explicit rejection completed before midnight cannot
  // publish in the next day. Unconfirmed outcomes retain both-day protection.
  if (owned && ((reply?.ok && messageIdentityMatches(reply.result, claim.targetChatId))
    || (reply && !reply.ok && reply.code >= 400 && reply.code < 500))) {
    db.prepare("DELETE FROM telegram_relay_media_keys WHERE outbox_id=? AND day_key>?").run(claim.job.id, relayDayKey(now));
  }
  db.prepare("UPDATE telegram_relay_outbox SET media_bytes=NULL WHERE id=? AND status NOT IN ('pending','sending')").run(claim.job.id);
  return nextSend;
}

const workers = globalThis as typeof globalThis & { telegramRelayWorkerStarted?: boolean };
export function startTelegramRelayWorker(decryptToken: DecryptToken) {
  if (workers.telegramRelayWorkerStarted) return;
  workers.telegramRelayWorkerStarted = true;
  void (async () => {
    try {
      const { relayFormattingDiagnostics } = await import("./telegram-relay-diagnostics");
      console.info("Telegram relay formatting audit.", JSON.stringify(relayFormattingDiagnostics(getSqlite(), Date.now(), Date.parse("2026-11-13T11:48:35Z"))));
      if (settings(getSqlite())?.relay_enabled !== 1) return;
      const { inspectBlockedRelayCaptionPreflights, sampleSelectedSourceEmoji, inspectConnectedBotEmojiQualification, inspectRecentRelayDeliveries } = await import("./telegram-account");
      for (let attempt = 0; attempt < 18; attempt++) {
        const blocked = await inspectBlockedRelayCaptionPreflights();
        if (blocked.state !== "busy" || attempt === 17) {
          console.info("Telegram relay blocked caption audit.", JSON.stringify(blocked));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        const sample = await sampleSelectedSourceEmoji();
        if (sample.state !== "busy" || attempt === 5) {
          console.info("Telegram relay source emoji audit.", JSON.stringify(sample));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
      let targetKind = "unknown";
      const snapshot = settings(getSqlite());
      const runtime = state(getSqlite());
      if (snapshot && runtime.target_chat_id < 0) {
        let token = "";
        try { token = decryptToken(snapshot.token_ciphertext); } catch { /* No credentials enter diagnostics. */ }
        if (token && botId(token) === runtime.bot_id) {
          const chat = await telegramRequest(token, "getChat", { chat_id: runtime.target_chat_id }).catch(() => null);
          if (chat?.ok && chat.result.id === runtime.target_chat_id && ["group", "supergroup", "channel"].includes(String(chat.result.type))) targetKind = String(chat.result.type);
        }
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        const qualification = await inspectConnectedBotEmojiQualification();
        if (qualification.state !== "busy" || attempt === 5) {
          console.info("Telegram relay emoji qualification audit.", JSON.stringify({ ...qualification, targetKind }));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
      await new Promise(resolve => setTimeout(resolve, 20_000));
      for (let attempt = 0; attempt < 6; attempt++) {
        const readback = await inspectRecentRelayDeliveries();
        if (readback.state !== "busy" || attempt === 5) {
          console.info("Telegram relay delivery readback audit.", JSON.stringify({ state: readback.state,
            sampledPosts: readback.sampledPosts, matchingCaptions: readback.matchingCaptions,
            customEmojiPosts: readback.customEmojiPosts, preservedCustomEmojiPosts: readback.preservedCustomEmojiPosts, safeLinkPosts: readback.safeLinkPosts,
            matchingButtonPosts: readback.matchingButtonPosts, invalidReferences: readback.invalidReferences,
            personalEditQualification: readback.personalEditQualification,
          }));
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
    } catch { console.warn("Telegram relay formatting audit is unavailable."); }
  })();
  let polling = false;
  let sending = false;
  let checking = false;
  let pollError = false;
  let sendError = false;
  let checkError = false;
  let monitorStatusAt = 0;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try { await pollTelegramRelayOnce(decryptToken); pollError = false; }
    catch { if (!pollError) console.error("Telegram photo relay could not verify its publishing destination."); pollError = true; }
    finally { polling = false; }
  };
  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      await deliverTelegramRelayOnce(decryptToken, Date.now, "media"); sendError = false;
    } catch { if (!sendError) console.error("Telegram photo relay could not process its queue."); sendError = true; }
    finally { sending = false; }
  };
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      await deliverTelegramRelayOnce(decryptToken, Date.now, "captions"); checkError = false;
      const now = Date.now();
      if (now - monitorStatusAt >= 60_000) {
        monitorStatusAt = now;
        console.info("Telegram relay caption monitor status.", JSON.stringify(relayCaptionWatchStatus(getSqlite(), now)));
      }
    }
    catch { if (!checkError) console.error("Telegram photo relay could not check published captions."); checkError = true; }
    finally { checking = false; }
  };
  void poll(); void send(); void check();
  setInterval(() => void poll(), WORKER_TICK_MS).unref();
  setInterval(() => void send(), WORKER_TICK_MS).unref();
  setInterval(() => void check(), WORKER_TICK_MS).unref();
}
