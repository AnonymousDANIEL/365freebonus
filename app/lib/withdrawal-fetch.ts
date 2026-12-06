import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

export class WithdrawalRetryAfterError extends Error {
  readonly retryAfterAt: number;
  constructor(retryAfterAt: number) { super("Withdrawal source requested a later retry"); this.retryAfterAt = retryAfterAt; }
}
function retryAt(value: string | undefined, now: number) {
  if (!value) return null;
  const time = /^\d+$/.test(value.trim()) ? now + Number(value.trim()) * 1000
    : /^[A-Za-z]{3},/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) && time > now && time < 8640000000000000 ? time : null;
}

const MAX_BYTES = 4 * 1024 * 1024;
const DEADLINE_MS = 10_000;
const MAX_REDIRECTS = 3;
const unzip = promisify(gunzip);
const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) reserved.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function publicWithdrawalUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password
    || !url.hostname.includes(".") || isIP(url.hostname) || !/^[a-z0-9.-]+$/i.test(url.hostname)
    || /\.(?:localhost|local|internal|lan|home\.arpa)\.?$/i.test(url.hostname) || url.hostname.endsWith(".")) {
    throw new Error("Unsupported withdrawal source URL");
  }
  url.hash = "";
  return url;
}

/** Shared validation for withdrawal sources configured from either admin form. */
export function normalizeWithdrawalSourceUrl(value: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) {
    throw new Error("Invalid public withdrawal source");
  }
  const normalized = publicWithdrawalUrl(value).href;
  if (normalized.length > 2048) throw new Error("Invalid public withdrawal source");
  return normalized;
}

// Validate the exact DNS answers used by the TLS socket, including after redirects.
// Keep the hostname in the HTTPS request for certificate verification and SNI.
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, verbatim: true }).then(answers => {
    const invalid = answers.some(({ address, family }) => {
      if (family === 4 && isIP(address) === 4) return reserved.check(address, "ipv4");
      if (family === 6 && isIP(address) === 6) return !globalV6.check(address, "ipv6") || reserved.check(address, "ipv6");
      return true;
    });
    if (!answers.length || invalid) callback(new Error("Unsupported withdrawal source address"), "");
    else if (options.all) callback(null, answers);
    else callback(null, answers[0].address, answers[0].family);
  }, () => callback(new Error("Withdrawal source lookup failed"), ""));
};

type WithdrawalFetchOptions = {
  signal?: AbortSignal;
  allowedOrigins?: readonly string[];
  walletMerchantId?: string;
};

function openSource(url: URL, signal: AbortSignal, body: string | undefined) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      agent: false, lookup: lookupPublic, signal, maxHeaderSize: 32_768,
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "text/html, application/json, text/plain;q=0.9",
        "accept-encoding": "gzip",
        "user-agent": "365FreeBonus/1.0 (+https://365freebonus.com/)",
        ...(body === undefined ? {} : {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
        }),
      },
    }, resolve);
    req.on("error", () => reject(new Error("Withdrawal source unavailable")));
    req.end(body);
  });
}

/** Read a public brand document or its specifically supported read-only wallet widget. */
export async function fetchWithdrawalSource(input: string, options: WithdrawalFetchOptions = {}): Promise<{
  url: string; contentType: string; text: string;
}> {
  let url = publicWithdrawalUrl(input);
  const origins = options.allowedOrigins ?? [url.origin];
  const timeout = AbortSignal.timeout(DEADLINE_MS);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let body: string | undefined;
  if (options.walletMerchantId !== undefined) {
    if (url.pathname !== "/getLiveStat.php" || url.search || !/^\d{1,20}$/.test(options.walletMerchantId)) {
      throw new Error("Invalid withdrawal widget request");
    }
    body = `background=1&mId=${options.walletMerchantId}`;
  }
  for (let redirect = 0; ; redirect++) {
    signal.throwIfAborted();
    if (!origins.includes(url.origin)) throw new Error("Unexpected withdrawal source origin");
    const response = await openSource(url, signal, body);
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        if (body !== undefined || redirect >= MAX_REDIRECTS || !response.headers.location) throw new Error("Unsupported withdrawal redirect");
        url = publicWithdrawalUrl(new URL(response.headers.location, url).href);
        continue;
      }
      if (response.statusCode === 429 || response.statusCode === 503) {
        const time = retryAt(response.headers["retry-after"], Date.now());
        if (time !== null) throw new WithdrawalRetryAfterError(time);
      }
      if (response.statusCode !== 200) throw new Error("Withdrawal source unavailable");
      const contentType = (response.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
      if (!/^(?:text\/(?:html|plain|javascript)|application\/(?:json|[\w.-]+\+json|xhtml\+xml|javascript))$/.test(contentType)) {
        throw new Error("Unsupported withdrawal source format");
      }
      const encoding = (response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
      if (encoding !== "identity" && encoding !== "gzip") throw new Error("Unsupported withdrawal encoding");
      if (Number(response.headers["content-length"]) > MAX_BYTES) throw new Error("Withdrawal response too large");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error("Withdrawal response too large");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, size);
      const decoded = encoding === "gzip" ? await unzip(bytes, { maxOutputLength: MAX_BYTES }) : bytes;
      signal.throwIfAborted();
      return { url: url.href, contentType, text: decoded.toString("utf8") };
    } finally {
      response.destroy();
    }
  }
}
