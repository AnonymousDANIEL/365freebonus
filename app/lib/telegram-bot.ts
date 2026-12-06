import { randomBytes } from "node:crypto";
import { request } from "node:https";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { RelayCaptionEntity } from "./telegram-relay-content";

type TelegramMethod = "getMe" | "getChat" | "getChatMember" | "getWebhookInfo" | "getFile" | "sendMessage" | "sendPhoto" | "sendAnimation" | "sendVideo" | "sendDocument" | "editMessageCaption" | "createChatInviteLink";
type TelegramBooleanMethod = "approveChatJoinRequest" | "declineChatJoinRequest" | "banChatMember" | "unbanChatMember";
export type TelegramUpload = { field: "photo" | "animation" | "video" | "document"; fileName: string; mime: string; bytes: Buffer };
type TelegramReply<Result> =
  | { ok: true; result: Result }
  | { ok: false; code: number; retryAfter: number }
  | null;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asUpdates(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  const records = value.map(asRecord);
  return records.every(record => record !== null) ? records : null;
}

function parseReply<Result>(body: string, parseResult: (value: unknown) => Result | null): TelegramReply<Result> {
  const reply = asRecord(JSON.parse(body));
  if (reply?.ok === true) {
    const result = parseResult(reply.result);
    return result !== null ? { ok: true, result } : null;
  }
  if (reply?.ok !== false || typeof reply.error_code !== "number") return null;
  const seconds = asRecord(reply.parameters)?.retry_after;
  return {
    ok: false,
    code: reply.error_code,
    retryAfter: typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0,
  };
}

function multipartPayload(parameters: Record<string, unknown>, upload: TelegramUpload) {
  const boundary = `365freebonus-${randomBytes(18).toString("hex")}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(parameters)) {
    if (value === undefined) continue;
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new TypeError("Invalid Telegram upload field name.");
    const content = typeof value === "string" ? value : JSON.stringify(value);
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n`));
  }
  const fileName = upload.fileName.replace(/[^A-Za-z0-9_.-]/g, "_") || `${upload.field}.bin`;
  const mime = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(upload.mime) ? upload.mime : "application/octet-stream";
  parts.push(
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${upload.field}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`),
    upload.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function requestTelegram<Result>(token: string, method: TelegramMethod | TelegramBooleanMethod | "getUpdates" | "answerCallbackQuery", parameters: Record<string, unknown>, parseResult: (value: unknown) => Result | null, upload?: TelegramUpload): Promise<TelegramReply<Result>> {
  // Telegram requires the token in the request path. Use Node HTTPS directly so
  // Next's fetch tracing never sees that URL, and keep raw replies private.
  return new Promise(resolve => {
    const maxReplyLength = method === "getUpdates" ? 524_288 : 65_536;
    const { body, contentType } = upload
      ? multipartPayload(parameters, upload)
      : { body: JSON.stringify(parameters), contentType: "application/json" };
    const outgoing = request({
      hostname: "api.telegram.org",
      method: "POST",
      path: `/bot${token}/${method}`,
      headers: { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) },
      signal: AbortSignal.timeout(upload && (upload.field === "video" || upload.mime.startsWith("video/")) ? 40_000 : upload || method === "getUpdates" ? 20_000 : 8_000),
    }, response => {
      let content = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        content += chunk;
        if (content.length > maxReplyLength) response.destroy();
      });
      response.on("end", () => {
        try { resolve(parseReply(content, parseResult)); }
        catch { resolve(null); }
      });
      response.on("error", () => resolve(null));
      response.on("close", () => resolve(null));
    });
    outgoing.on("error", () => resolve(null));
    outgoing.end(body);
  });
}

export function telegramRequest(token: string, method: TelegramMethod, parameters: Record<string, unknown> = {}, upload?: TelegramUpload) {
  return requestTelegram(token, method, parameters, asRecord, upload);
}

type PrivateUpload = { path: string; fileName: string; bytes: number };
type PrivateMediaKind = "photo" | "animation" | "video";
const privateMediaMethods = { photo: "sendPhoto", animation: "sendAnimation", video: "sendVideo" } as const;
const privateMediaLimits = { photo: 10 * 1024 * 1024, animation: 20 * 1024 * 1024, video: 50 * 1024 * 1024 } as const;

/** Stream one private MP4 for the Hot video workflow, which has no caption. */
export async function telegramVideoFileRequest(token: string, parameters: Record<string, unknown>, upload: PrivateUpload) {
  if (Object.keys(parameters).some(key => !["chat_id", "reply_markup", "supports_streaming", "disable_notification"].includes(key))) return null;
  return telegramPrivateMediaFileRequest(token, parameters, upload, "video", "video/mp4");
}

/** Scheduled posts send the caption and attachment in one Telegram message. */
export async function telegramScheduledMediaFileRequest(token: string, chatId: number, caption: string,
  upload: PrivateUpload & { kind: PrivateMediaKind; mime: string }) {
  const mediaMimes = { photo: ["image/jpeg", "image/png"], animation: ["image/gif"], video: ["video/mp4"] };
  if (!mediaMimes[upload.kind]?.includes(upload.mime) || caption.length > 1024) return null;
  return telegramPrivateMediaFileRequest(token, { chat_id: chatId, caption }, upload, upload.kind, upload.mime);
}

async function telegramPrivateMediaFileRequest(token: string, parameters: Record<string, unknown>,
  upload: PrivateUpload, kind: PrivateMediaKind, mime: string): Promise<TelegramReply<Record<string, unknown>>> {
  if (!Number.isSafeInteger(upload.bytes) || upload.bytes < (kind === "video" ? 24 : 1) || upload.bytes > privateMediaLimits[kind]) return null;
  let handle: Awaited<ReturnType<typeof open>>;
  try { handle = await open(upload.path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size !== upload.bytes) return null;
    const boundary = `365freebonus-${randomBytes(18).toString("hex")}`;
    const parts: Buffer[] = [];
    for (const [name, value] of Object.entries(parameters)) if (value !== undefined) {
      const content = typeof value === "string" ? value : JSON.stringify(value);
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n`));
    }
    const fileName = upload.fileName.replace(/[^A-Za-z0-9_.-]/g, "_") || (kind === "video" ? "video.mp4" : `${kind}.bin`);
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${kind}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`));
    const prefix = Buffer.concat(parts), suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    if (prefix.length > 65_536) return null;
    const source = handle.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 });
    let total = 0;
    const body = Readable.from((async function* () {
      yield prefix;
      for await (const chunk of source) {
        total += chunk.length;
        if (total > upload.bytes) throw new Error("Media size changed.");
        yield chunk;
      }
      if (total !== upload.bytes) throw new Error("Media size changed.");
      yield suffix;
    })());
    try {
      return await postTelegramStream(token, privateMediaMethods[kind], boundary, body, prefix.length + upload.bytes + suffix.length,
        kind === "photo" ? 20_000 : 40_000, asRecord);
    } finally { source.destroy(); }
  } catch { return null; }
  finally { await handle.close().catch(() => undefined); }
}

function postTelegramStream<Result>(token: string, method: string, boundary: string, body: Readable,
  length: number, timeout: number, parse: (value: unknown) => Result | null): Promise<TelegramReply<Result>> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: TelegramReply<Result>) => {
      if (settled) return;
      settled = true;
      body.destroy();
      resolve(value);
    };
    const outgoing = request({ hostname: "api.telegram.org", method: "POST", path: `/bot${token}/${method}`,
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": length },
      signal: AbortSignal.timeout(timeout),
    }, response => {
      let content = "";
      response.setEncoding("utf8");
      const maxReplyLength = method === "sendMediaGroup" ? 524_288 : 65_536;
      response.on("data", chunk => { content += chunk; if (content.length > maxReplyLength) response.destroy(); });
      response.on("end", () => { try { finish(parseReply(content, parse)); } catch { finish(null); } });
      response.on("error", () => finish(null));
      response.on("close", () => finish(null));
    });
    outgoing.on("error", () => finish(null));
    void pipeline(body, outgoing).catch(() => finish(null));
  });
}

type RelayAlbumFile = { byteLength: number; readBytes: () => Buffer };
export type RelayAlbumUpload = ({ bytes: Buffer } | RelayAlbumFile) & {
  kind: "photo" | "video";
  mime: string;
  caption: string;
  entities: readonly RelayCaptionEntity[];
  spoiler: boolean;
};

export function relayAlbumUsesDocuments(media: readonly Pick<RelayAlbumUpload, "kind" | "mime">[]) {
  return media.some(item => item.kind === "video" && item.mime !== "video/mp4");
}

export const RELAY_ALBUM_UPLOAD_TIMEOUT_MS = 150_000;

export async function telegramRelayAlbumRequest(token: string, targetChatId: number, media: readonly RelayAlbumUpload[]): Promise<TelegramReply<Record<string, unknown>[]>> {
  if (!Number.isSafeInteger(targetChatId) || targetChatId >= 0 || media.length < 2 || media.length > 10) return null;
  const documents = relayAlbumUsesDocuments(media);
  const boundary = `365freebonus-${randomBytes(18).toString("hex")}`;
  const descriptors = [];
  const parts: (Buffer | RelayAlbumFile)[] = [];
  for (const [i, item] of media.entries()) {
    const file = "bytes" in item ? item.bytes : item;
    if (!Number.isSafeInteger(file.byteLength) || file.byteLength <= 0 || file.byteLength > privateMediaLimits[item.kind]
      || item.caption.length > 1024 || !Array.isArray(item.entities)) return null;
    if (item.kind === "photo" ? !/^image\/(jpeg|png|webp)$/.test(item.mime)
      : item.kind !== "video" || !/^video\/[a-z0-9.+-]{1,80}$/.test(item.mime) || (!documents && item.mime !== "video/mp4")) return null;
    if (documents && item.spoiler) return null;
    const type = documents ? "document" : item.kind;
    const name = `media${i}`;
    const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
      "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv" } as Record<string,string>)[item.mime] || "bin";
    descriptors.push({ type, media: `attach://${name}`, caption: item.caption, caption_entities: item.entities,
      ...(type === "video" ? { supports_streaming: true } : {}), ...(item.spoiler && !documents ? { has_spoiler: true } : {}) });
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}.${ext}"\r\nContent-Type: ${item.mime}\r\n\r\n`),
      file, Buffer.from("\r\n"));
  }
  const fields = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${targetChatId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="media"\r\n\r\n${JSON.stringify(descriptors)}\r\n`);
  parts.unshift(fields);
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  // Read one file at a time. A ten-video album must not load ten SQLite blobs at once.
  const body = Readable.from((function* () {
    for (const part of parts) {
      const bytes = Buffer.isBuffer(part) ? part : part.readBytes();
      if (!Buffer.isBuffer(bytes) || bytes.length !== part.byteLength) throw new Error("Album media changed.");
      for (let offset = 0; offset < bytes.length; offset += 65_536) yield bytes.subarray(offset, offset + 65_536);
    }
  })());
  return postTelegramStream(token, "sendMediaGroup", boundary, body, parts.reduce((total, part) => total + part.byteLength, 0),
    RELAY_ALBUM_UPLOAD_TIMEOUT_MS, value => {
      const messages = asUpdates(value);
      return messages?.length === media.length ? messages : null;
    });
}

/** Moderation methods return true, rather than a Message or Chat object. */
export function telegramBooleanRequest(token: string, method: TelegramBooleanMethod, parameters: Record<string, unknown>) {
  return requestTelegram(token, method, parameters, value => value === true ? true : null);
}

export function telegramUpdates(token: string, offset: number) {
  return requestTelegram(token, "getUpdates", { offset, timeout: 10, limit: 10, allowed_updates: ["chat_member", "message", "callback_query", "chat_join_request", "my_chat_member", "channel_post"] }, asUpdates);
}

/** The promotion bot owns a separate update stream from the private ChatBot. */
export function telegramRelayUpdates(token: string, offset: number) {
  return requestTelegram(token, "getUpdates", { offset, timeout: 10, limit: 20, allowed_updates: ["message", "channel_post", "edited_message", "edited_channel_post", "my_chat_member"] }, asUpdates);
}

export async function answerTelegramCallback(token: string, queryId: string): Promise<boolean> {
  const reply = await requestTelegram(token, "answerCallbackQuery", { callback_query_id: queryId }, value => value === true ? true : null);
  return reply?.ok === true;
}
