import { createHash, randomUUID } from "node:crypto";
import { publishWithdrawalChange } from "./withdrawal-events";
import { normalizeWithdrawalSourceUrl } from "./withdrawal-fetch";
import { getSqlite } from "./sqlite";
import { publicBrandDetailPath } from "./public-brand-pages";
import { defaultSettings, seedBrands, DEFAULT_PROMOTION_DAYS, PROMOTION_DAY_MS, PROMOTION_START_GRACE_MS, effectiveBrandCategory, isBrandPublished, normalizeBrandCategory, isSafeSocialUrl, isValidPromotionStart, PromotionValidationError, SettingsValidationError, type ManagedBrand, type Brand, type BrandCategory, type SiteSettings, type DirectoryData } from "./directory";

const brandColumns = "id, name, slug, category, tagline, description, color, icon, image_url AS imageUrl, featured, published, sort_order AS sortOrder, link, promotion_days AS promotionDays, promotion_expires_at AS promotionExpiresAt, promotion_starts_at AS promotionStartsAt, publish_at AS publishAt";
const publicBrandVisibility = "published = 1 AND (publish_at IS NULL OR publish_at <= ?)";
const settingsColumns = "name, eyebrow, headline, description, announcement, contact_url AS contactUrl, cover_image_url AS coverImageUrl, avatar_image_url AS avatarImageUrl, whatsapp_url AS whatsappUrl, whatsapp_enabled AS whatsappEnabled, telegram_url AS telegramUrl, telegram_enabled AS telegramEnabled, facebook_url AS facebookUrl, facebook_enabled AS facebookEnabled";
function asSettings(row: Record<string, unknown>): SiteSettings {
  return { ...row, whatsappEnabled: row.whatsappEnabled === 1, telegramEnabled: row.telegramEnabled === 1, facebookEnabled: row.facebookEnabled === 1 } as SiteSettings;
}
function asBrand(row: Record<string, unknown>): Brand {
  const category = normalizeBrandCategory(row.category);
  const promotionDays = category !== "All" && typeof row.promotionDays === "number" && Number.isInteger(row.promotionDays) && row.promotionDays >= 1 && row.promotionDays <= 365 ? row.promotionDays : null;
  const promotionExpiresAt = category !== "All" && typeof row.promotionExpiresAt === "number" && Number.isSafeInteger(row.promotionExpiresAt) && row.promotionExpiresAt > 0 ? row.promotionExpiresAt : null;
  const promotionStartsAt = category !== "All" && isValidPromotionStart(row.promotionStartsAt) ? row.promotionStartsAt : null;
  const publishAt = isValidPromotionStart(row.publishAt) ? row.publishAt : null;
  return { ...row, category, promotionDays, promotionExpiresAt, promotionStartsAt, publishAt, featured: Boolean(row.featured), published: Boolean(row.published) } as Brand;
}
function publicBrand(brand: Brand, now: number): Brand {
  const { publishAt: _publishAt, ...visible } = brand;
  const start = brand.promotionStartsAt;
  if (brand.category !== "All" && typeof start === "number" && start > now && brand.promotionExpiresAt !== null && brand.promotionExpiresAt > start) {
    return { ...visible, category: "All", scheduledCategory: brand.category };
  }
  return { ...visible, category: effectiveBrandCategory(brand, now) };
}
function brandValues(brand: Brand) {
  return [brand.id, brand.name, brand.slug, brand.category, brand.tagline, brand.description, brand.color, brand.icon, brand.imageUrl, Number(brand.featured), Number(brand.published), brand.sortOrder, brand.link, brand.promotionDays, brand.promotionExpiresAt, brand.promotionStartsAt ?? null, brand.publishAt ?? null];
}
function initializeDirectory() {
  const db = getSqlite();
  if (!db.prepare("SELECT id FROM site_settings WHERE id = 'primary'").get()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Seeding is atomic and runs once; deleting a brand will never recreate it.
      const settings = defaultSettings;
      const result = db.prepare("INSERT OR IGNORE INTO site_settings (id, name, eyebrow, headline, description, announcement, contact_url, cover_image_url, avatar_image_url, whatsapp_url, whatsapp_enabled, telegram_url, telegram_enabled, facebook_url, facebook_enabled) VALUES ('primary', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(settings.name, settings.eyebrow, settings.headline, settings.description, settings.announcement, settings.contactUrl, settings.coverImageUrl, settings.avatarImageUrl, settings.whatsappUrl, Number(settings.whatsappEnabled), settings.telegramUrl, Number(settings.telegramEnabled), settings.facebookUrl, Number(settings.facebookEnabled));
      if (result.changes) {
        const insert = db.prepare("INSERT OR IGNORE INTO brands (id, name, slug, category, tagline, description, color, icon, image_url, featured, published, sort_order, link, promotion_days, promotion_expires_at, promotion_starts_at, publish_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const brand of seedBrands) insert.run(...brandValues(brand));
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  return db;
}

/** Validator for the rendered public directory, including visible promotion and publication changes. */
export function publicDirectoryETag(json: string): string {
  return 'W/"' + createHash("sha256").update(json).digest("base64url") + '"';
}

export async function readDirectory(includeDrafts = false, now = Date.now(), adminPath?: string): Promise<DirectoryData> {
  const db = initializeDirectory();
  const settings = db.prepare(`SELECT ${settingsColumns} FROM site_settings WHERE id = 'primary'`).get();
  if (!settings) throw new Error("Website settings could not be loaded.");
  const where = includeDrafts ? "" : `WHERE ${publicBrandVisibility}`;
  const rows = db.prepare(`SELECT ${brandColumns}${includeDrafts ? ", withdrawal_url AS withdrawalUrl" : ""} FROM brands ${where} ORDER BY sort_order, name`).all(...(includeDrafts ? [] : [now]));
  const brands = rows.map(asBrand);
  const savedSettings = asSettings(settings);
  const visibleSettings = includeDrafts ? savedSettings : {
    ...savedSettings,
    whatsappUrl: savedSettings.whatsappEnabled ? savedSettings.whatsappUrl : "",
    telegramUrl: savedSettings.telegramEnabled ? savedSettings.telegramUrl : "",
    facebookUrl: savedSettings.facebookEnabled ? savedSettings.facebookUrl : "",
  };
  const data: DirectoryData = { settings: visibleSettings, brands: includeDrafts ? brands : brands.map(brand => publicBrand(brand, now)) };
  if (!includeDrafts && adminPath !== undefined) {
    data.brands = data.brands.map(brand => {
      const detailPath = publicBrandDetailPath(brand, adminPath, now, data.brands);
      return detailPath ? { ...brand, detailPath } : brand;
    });
  }
  if (!includeDrafts) {
    const next = db.prepare("SELECT MIN(publish_at) AS nextPublishAt FROM brands WHERE published=1 AND publish_at > ?").get(now);
    if (isValidPromotionStart(next?.nextPublishAt)) data.nextPublishAt = next.nextPublishAt;
  }
  return data;
}

export function readPublicBrandIdBySlug(slug: string, now = Date.now()): string | null {
  const row = initializeDirectory().prepare(`SELECT id FROM brands WHERE slug = ? AND ${publicBrandVisibility}`).get(slug, now);
  return typeof row?.id === "string" ? row.id : null;
}

/** Lookup preserves all existing public short links, including published brands too thin to index. */
export function readPublicBrandBySlug(slug: string, now = Date.now()): Brand | null {
  const row = initializeDirectory().prepare(`SELECT ${brandColumns} FROM brands WHERE slug = ? AND ${publicBrandVisibility}`).get(slug, now);
  return row ? publicBrand(asBrand(row), now) : null;
}

export async function readPublicBrandDetailPages(adminPath: string, now = Date.now()): Promise<Brand[]> {
  const { brands } = await readDirectory(false, now, adminPath);
  return brands.filter(brand => Boolean(brand.detailPath));
}

export type BrandWriteInput = Omit<Brand, "id" | "category" | "promotionDays" | "promotionExpiresAt" | "scheduledCategory" | "publishAt" | "detailPath"> & {
  category?: BrandCategory | "Gaming" | "Lifestyle" | "Entertainment";
  promotionDays?: number | null;
  promotionExpiresAt?: number | null;
  autoPublishAtStart?: boolean;
  withdrawalSourceChange?: { url: string | null; expectedUrl: string | null };
};

export class BrandWithdrawalConflictError extends Error {}

function sourceAfterChange(current: string | null, change: BrandWriteInput["withdrawalSourceChange"]): string | null {
  if (change === undefined) return current;
  let next: string | null;
  try { next = normalizeWithdrawalSourceUrl(change.url); }
  catch { throw new SettingsValidationError("请输入有效的公开 HTTPS 提款来源网址。"); }
  if (next !== current && change.expectedUrl !== current) throw new BrandWithdrawalConflictError("提款来源已更改，请重新载入后再编辑。");
  return next;
}

function promotionDuration(input: number | null | undefined, fallback: number): number {
  if (input === null || input === undefined) return fallback;
  if (!Number.isInteger(input) || input < 1 || input > 365) throw new RangeError("Promotion duration must be between 1 and 365 days.");
  return input;
}

function promotionStart(input: number | null | undefined, previous: number | null, now: number, autoPublishAtStart = false): number | null {
  if (input === undefined) return previous;
  if (input === null) return null;
  if (!isValidPromotionStart(input)) throw new PromotionValidationError("请输入有效的推广开始时间。");
  // Minute-resolution inputs and an in-flight request can cross the deadline.
  // A bounded grace applies only to an explicit automatic-publication intent.
  const earliest = now - (autoPublishAtStart ? PROMOTION_START_GRACE_MS : 0);
  if (input !== previous && input < earliest) throw new PromotionValidationError("推广开始时间已过，请选择未来时间；若要立即开始，请清空定时时间。");
  return input;
}

function enqueuePromotion(db: ReturnType<typeof getSqlite>, brandId: string, now: number) {
  db.prepare(`INSERT INTO telegram_promotion_outbox (brand_id, revision, created_at) VALUES (?, ?, ?)
    ON CONFLICT(brand_id) DO UPDATE SET revision=excluded.revision, status='pending',
      attempts=0, next_attempt_at=0, last_error='', sent_at=NULL, message_id=NULL, created_at=excluded.created_at
  `).run(brandId, randomUUID(), now);
}

/** Dispatch after the write commits. Draft-only edits never invalidate public streams. */
function notifyWithdrawalBrandChange(before: ManagedBrand | null, after: ManagedBrand | null, now: number) {
  const old = before && isBrandPublished(before, now) ? before : null;
  const next = after && isBrandPublished(after, now) ? after : null;
  if (!old && !next) return;
  const visibilityOrSource = !old || !next || old.slug !== next.slug || old.withdrawalUrl !== next.withdrawalUrl;
  const publicChanged = visibilityOrSource || old?.name !== next?.name || old?.imageUrl !== next?.imageUrl;
  const adminChanged = visibilityOrSource || old?.name !== next?.name || old?.link !== next?.link || old?.sortOrder !== next?.sortOrder;
  if (!publicChanged && !adminChanged) return;
  if (old) publishWithdrawalChange({ brandSlug: old.slug, publicChanged, adminChanged });
  if (next && next.slug !== old?.slug) publishWithdrawalChange({ brandSlug: next.slug, publicChanged, adminChanged });
}

export function createBrand(input: BrandWriteInput & { id: string }, now = Date.now()): ManagedBrand {
  const db = initializeDirectory();
  const category = normalizeBrandCategory(input.category);
  const promotionDays = category === "All" ? null : promotionDuration(input.promotionDays, DEFAULT_PROMOTION_DAYS);
  const promotionStartsAt = category === "All" ? null : promotionStart(input.promotionStartsAt, null, now, input.autoPublishAtStart === true);
  // Derive the deadline from the accepted start and duration.
  const promotionExpiresAt = promotionDays === null ? null : (promotionStartsAt ?? now) + promotionDays * PROMOTION_DAY_MS;
  const { autoPublishAtStart, withdrawalSourceChange, ...details } = input;
  const withdrawalUrl = sourceAfterChange(null, withdrawalSourceChange);
  const publishAt = autoPublishAtStart === true && promotionStartsAt !== null ? promotionStartsAt : null;
  const brand: Brand = { ...details, category, promotionDays, promotionStartsAt, promotionExpiresAt, publishAt, published: input.published || publishAt !== null };
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO brands (id, name, slug, category, tagline, description, color, icon, image_url, featured, published, sort_order, link, promotion_days, promotion_expires_at, promotion_starts_at, publish_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(...brandValues(brand));
    if (withdrawalUrl !== null) db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run(withdrawalUrl, brand.id);
    if (category !== "All") enqueuePromotion(db, brand.id, now);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const created = { ...brand, withdrawalUrl };
  notifyWithdrawalBrandChange(null, created, now);
  return created;
}

export function updateBrand(id: string, input: BrandWriteInput, now = Date.now()): ManagedBrand | null {
  const db = initializeDirectory();
  let before: ManagedBrand, after: ManagedBrand;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(`SELECT ${brandColumns}, withdrawal_url AS withdrawalUrl FROM brands WHERE id=?`).get(id);
    if (!row) { db.exec("COMMIT"); return null; }
    const previous = asBrand(row);
    const currentUrl = typeof row.withdrawalUrl === "string" ? row.withdrawalUrl : null;
    const withdrawalUrl = sourceAfterChange(currentUrl, input.withdrawalSourceChange);
    const category = normalizeBrandCategory(input.category);
    const promotionDays = category === "All" ? null : promotionDuration(input.promotionDays, previous.promotionDays ?? DEFAULT_PROMOTION_DAYS);
    const previousStart = previous.promotionStartsAt ?? null;
    const categoryChanged = category !== previous.category;
    // Older clients can reassign a started promotion without a start field.
    // A new assignment starts now unless a future schedule or explicit start is supplied.
    const startsImmediately = categoryChanged && input.promotionStartsAt === undefined && previousStart !== null && previousStart < now;
    const promotionStartsAt = category === "All" || startsImmediately ? null : promotionStart(input.promotionStartsAt, previousStart, now, input.autoPublishAtStart === true);
    const assignmentChanged = categoryChanged || promotionStartsAt !== previousStart;
    const durationChanged = promotionDays !== previous.promotionDays;
    let promotionExpiresAt = previous.promotionExpiresAt;
    if (promotionDays === null) promotionExpiresAt = null;
    else if (assignmentChanged || durationChanged) promotionExpiresAt = (promotionStartsAt ?? now) + promotionDays * PROMOTION_DAY_MS;
    const { autoPublishAtStart, withdrawalSourceChange, ...details } = input;
    const previousPublishAt = previous.publishAt ?? null;
    const wasPublic = isBrandPublished(previous, now);
    const wasWaiting = previous.published && !wasPublic;
    const scheduleRequested = autoPublishAtStart === true && promotionStartsAt !== null
      && promotionStartsAt === input.promotionStartsAt
      && (promotionStartsAt >= now - PROMOTION_START_GRACE_MS || promotionStartsAt === previousPublishAt);
    const published = input.published || scheduleRequested;
    let publishAt: number | null = null;
    if (published) {
      if (wasPublic) publishAt = previousPublishAt;
      else if (wasWaiting || scheduleRequested) publishAt = promotionStartsAt;
    }
    const brand: Brand = { ...details, id, category, promotionDays, promotionStartsAt, promotionExpiresAt, publishAt, published };
    const reactivated = durationChanged && previous.promotionExpiresAt !== null && previous.promotionExpiresAt <= now && effectiveBrandCategory(brand, now) !== "All";
    // Reading and updating under one SQLite write lock makes repeated identical
    // requests preserve the first deadline, including retries after expiry.
    db.prepare("UPDATE brands SET name=?, slug=?, category=?, tagline=?, description=?, color=?, icon=?, image_url=?, featured=?, published=?, sort_order=?, link=?, promotion_days=?, promotion_expires_at=?, promotion_starts_at=?, publish_at=? WHERE id=?").run(...brandValues(brand).slice(1), id);
    if (currentUrl !== withdrawalUrl) db.prepare("UPDATE brands SET withdrawal_url=? WHERE id=?").run(withdrawalUrl, id);
    if (category === "All") db.prepare("DELETE FROM telegram_promotion_outbox WHERE brand_id=?").run(id);
    else if (assignmentChanged || reactivated) enqueuePromotion(db, id, now);
    else if (!previous.published && published) {
      // First publication is a fresh availability event for private subscribers,
      // even when the draft's promotion revision was created much earlier.
      // Preserve that revision/status so completed deliveries stay deduplicated.
      db.prepare("UPDATE telegram_promotion_outbox SET created_at=? WHERE brand_id=?").run(now, id);
    }
    before = { ...previous, withdrawalUrl: currentUrl };
    after = { ...brand, withdrawalUrl };
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  notifyWithdrawalBrandChange(before, after, now);
  return after;
}

export function deleteBrand(id: string): boolean {
  const row = initializeDirectory().prepare("DELETE FROM brands WHERE id=? RETURNING slug,published,publish_at").get(id);
  if (row?.published === 1 && (row.publish_at === null || Number(row.publish_at) <= Date.now())) {
    publishWithdrawalChange({ brandSlug: String(row.slug), publicChanged: true, adminChanged: true });
  }
  return Boolean(row);
}

type OptionalSettings = Pick<SiteSettings, "coverImageUrl" | "avatarImageUrl" | "whatsappUrl" | "whatsappEnabled" | "telegramUrl" | "telegramEnabled" | "facebookUrl" | "facebookEnabled">;
type SettingsUpdate = Omit<SiteSettings, keyof OptionalSettings> & Partial<OptionalSettings>;
const socialChannels = [
  { name: "WhatsApp", urlKey: "whatsappUrl", enabledKey: "whatsappEnabled" },
  { name: "Telegram", urlKey: "telegramUrl", enabledKey: "telegramEnabled" },
  { name: "Facebook", urlKey: "facebookUrl", enabledKey: "facebookEnabled" },
] as const;

export function updateSettings(settings: SettingsUpdate): SiteSettings {
  const db = initializeDirectory();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(`SELECT ${settingsColumns} FROM site_settings WHERE id='primary'`).get();
    if (!row) throw new Error("Website settings could not be loaded.");
    const previous = asSettings(row);
    const social = {} as Pick<SiteSettings, "whatsappUrl" | "whatsappEnabled" | "telegramUrl" | "telegramEnabled" | "facebookUrl" | "facebookEnabled">;
    for (const { name, urlKey, enabledKey } of socialChannels) {
      const rawUrl = settings[urlKey] === undefined ? previous[urlKey] : settings[urlKey];
      const enabled = settings[enabledKey] === undefined ? previous[enabledKey] : settings[enabledKey];
      if (typeof rawUrl !== "string" || typeof enabled !== "boolean") throw new SettingsValidationError(`${name} 联系设置格式不正确。`);
      const url = rawUrl.trim();
      if ((url && !isSafeSocialUrl(url)) || (enabled && !url)) throw new SettingsValidationError(`请为 ${name} 填写完整的 http:// 或 https:// 链接后再显示。`);
      social[urlKey] = url;
      social[enabledKey] = enabled;
    }
    // Merge under the same write lock so older saves cannot erase social links
    // or invalidate a concurrent enable/disable change.
    const saved = db.prepare(`UPDATE site_settings SET
      name=?, eyebrow=?, headline=?, description=?, announcement=?, contact_url=?,
      cover_image_url=COALESCE(?, cover_image_url), avatar_image_url=COALESCE(?, avatar_image_url),
      whatsapp_url=?, whatsapp_enabled=?, telegram_url=?, telegram_enabled=?, facebook_url=?, facebook_enabled=?
      WHERE id='primary' RETURNING ${settingsColumns}`).get(settings.name, settings.eyebrow, settings.headline, settings.description, settings.announcement, settings.contactUrl, settings.coverImageUrl ?? null, settings.avatarImageUrl ?? null, social.whatsappUrl, Number(social.whatsappEnabled), social.telegramUrl, Number(social.telegramEnabled), social.facebookUrl, Number(social.facebookEnabled));
    if (!saved) throw new Error("Website settings could not be updated.");
    db.exec("COMMIT");
    return asSettings(saved);
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
