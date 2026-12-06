import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import path from "node:path";

const databases = globalThis as typeof globalThis & { __directorySqlite?: Map<string, DatabaseSync> };
const migrated = new WeakSet<DatabaseSync>();

export function getDataDirectory(): string {
  return path.resolve(process.env.DATA_DIR || path.join(process.cwd(), ".data"));
}

function migrate(db: DatabaseSync) {
  if (migrated.has(db)) return;
  const readVersion = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (readVersion() < 40) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Read again inside the write lock, so concurrent process starts cannot
      // apply the same ALTER statements twice.
      const version = readVersion();
      if (version === 0) db.exec(`
      CREATE TABLE IF NOT EXISTS brands (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL, tagline TEXT NOT NULL, description TEXT NOT NULL,
        color TEXT NOT NULL, icon TEXT NOT NULL, image_url TEXT NOT NULL DEFAULT '',
        featured INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0, link TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS site_settings (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, eyebrow TEXT NOT NULL,
        headline TEXT NOT NULL, description TEXT NOT NULL, announcement TEXT NOT NULL,
        contact_url TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS admin_sessions (
        id_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS login_attempts (
        ip_hash TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_attempts_expiry ON login_attempts(expires_at);
      PRAGMA user_version = 1;`);
      if (version < 2) db.exec(`
        ALTER TABLE site_settings ADD COLUMN cover_image_url TEXT NOT NULL DEFAULT '';
        ALTER TABLE site_settings ADD COLUMN avatar_image_url TEXT NOT NULL DEFAULT '';
        PRAGMA user_version = 2;
      `);
      if (version < 3) db.exec(`
        ALTER TABLE brands ADD COLUMN promotion_days INTEGER DEFAULT NULL;
        ALTER TABLE brands ADD COLUMN promotion_expires_at INTEGER DEFAULT NULL;
        UPDATE brands SET category = 'All'
          WHERE category NOT IN ('All', 'Update', 'New');
        UPDATE brands SET promotion_days = NULL, promotion_expires_at = NULL
          WHERE category = 'All';
        PRAGMA user_version = 3;
      `);
      if (version < 4) {
        db.exec(`
          ALTER TABLE site_settings ADD COLUMN whatsapp_url TEXT NOT NULL DEFAULT '';
          ALTER TABLE site_settings ADD COLUMN whatsapp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (whatsapp_enabled IN (0, 1));
          ALTER TABLE site_settings ADD COLUMN telegram_url TEXT NOT NULL DEFAULT '';
          ALTER TABLE site_settings ADD COLUMN telegram_enabled INTEGER NOT NULL DEFAULT 0 CHECK (telegram_enabled IN (0, 1));
          ALTER TABLE site_settings ADD COLUMN facebook_url TEXT NOT NULL DEFAULT '';
          ALTER TABLE site_settings ADD COLUMN facebook_enabled INTEGER NOT NULL DEFAULT 0 CHECK (facebook_enabled IN (0, 1));
        `);
        // Replace only the exact former defaults, once. Later CMS edits and
        // custom headlines/descriptions remain the owner's content.
        db.prepare("UPDATE site_settings SET headline = ? WHERE headline = ?").run(
          "365 Free Bonus\nFind your favourite.", "Discover more.\nFind your favourite.",
        );
        db.prepare("UPDATE site_settings SET description = ? WHERE description = ?").run(
          "Free bonus offers.\nFind your next favourite at 365 FreeBonus.",
          "Thoughtfully chosen brands and fresh ideas, all in one elegant space. Take a look around — your next favourite could be here.",
        );
        db.exec("PRAGMA user_version = 4;");
      }
      if (version < 5) db.exec(`
        ALTER TABLE brands ADD COLUMN promotion_starts_at INTEGER DEFAULT NULL;
        CREATE TABLE telegram_promotion_outbox (
          brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
          revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '', sent_at INTEGER, message_id INTEGER
        );
        CREATE TABLE telegram_promotion_settings (
          id TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
          chat_id TEXT NOT NULL, token_ciphertext TEXT NOT NULL
        );
        PRAGMA user_version = 5;
      `);
      if (version < 6) db.exec(`
        ALTER TABLE brands ADD COLUMN publish_at INTEGER DEFAULT NULL;
        PRAGMA user_version = 6;
      `);
      if (version < 7) db.exec(`
        ALTER TABLE telegram_promotion_settings ADD COLUMN promotion_message TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_promotion_settings ADD COLUMN welcome_enabled INTEGER NOT NULL DEFAULT 0 CHECK (welcome_enabled IN (0, 1));
        ALTER TABLE telegram_promotion_settings ADD COLUMN welcome_chat_id TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_promotion_settings ADD COLUMN welcome_message TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_promotion_settings ADD COLUMN welcome_started_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE telegram_promotion_settings ADD COLUMN welcome_revision TEXT NOT NULL DEFAULT '';
        CREATE TABLE telegram_welcome_state (
          id TEXT PRIMARY KEY, revision TEXT NOT NULL,
          next_offset INTEGER NOT NULL DEFAULT 0, last_polled_at INTEGER NOT NULL DEFAULT 0,
          next_poll_at INTEGER NOT NULL DEFAULT 0, lease_id TEXT NOT NULL DEFAULT '',
          lease_until INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT ''
        );
        PRAGMA user_version = 7;
      `);
      if (version < 8) db.exec(`
        ALTER TABLE telegram_promotion_settings ADD COLUMN chat_bot_token_ciphertext TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_promotion_settings ADD COLUMN keyword_enabled INTEGER NOT NULL DEFAULT 0 CHECK (keyword_enabled IN (0, 1));
        ALTER TABLE telegram_promotion_settings ADD COLUMN keyword_started_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE telegram_welcome_state ADD COLUMN keyword_replies INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE telegram_keyword_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT, keyword TEXT NOT NULL, keyword_key TEXT NOT NULL,
          match_mode TEXT NOT NULL CHECK (match_mode IN ('exact', 'contains')),
          response TEXT NOT NULL, UNIQUE (keyword_key, match_mode)
        );
        UPDATE telegram_promotion_settings SET welcome_enabled = 0, welcome_started_at = 0, welcome_revision = '';
        DELETE FROM telegram_welcome_state;
        PRAGMA user_version = 8;
      `);
      if (version < 9) db.exec(`
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_enabled INTEGER NOT NULL DEFAULT 0 CHECK (private_enabled IN (0, 1));
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_started_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_start_message TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_welcome_state ADD COLUMN private_replies INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE telegram_private_contacts (user_id INTEGER PRIMARY KEY);
        PRAGMA user_version = 9;
      `);
      if (version < 10) db.exec(`
        CREATE TABLE popup_notices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          image_url TEXT NOT NULL,
          link TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 99999)
        );
        CREATE INDEX popup_notices_public_order ON popup_notices(enabled, sort_order, id);
        PRAGMA user_version = 10;
      `);
      if (version < 11) db.exec(`
        CREATE TABLE admin_credentials (
          id TEXT PRIMARY KEY CHECK (id = 'primary'),
          password_hash TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        PRAGMA user_version = 11;
      `);
      if (version < 12) db.exec(`
        CREATE TABLE website_logins (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, login_url TEXT NOT NULL, verify_url TEXT NOT NULL,
          success_text TEXT NOT NULL, username TEXT NOT NULL, password_ciphertext TEXT NOT NULL,
          session_ciphertext TEXT NOT NULL DEFAULT '',
          username_field TEXT NOT NULL DEFAULT '', password_field TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          interval_minutes INTEGER NOT NULL DEFAULT 30 CHECK (interval_minutes BETWEEN 15 AND 1440),
          status TEXT NOT NULL DEFAULT 'idle', message TEXT NOT NULL DEFAULT '',
          last_attempt_at INTEGER, last_success_at INTEGER, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          requested INTEGER NOT NULL DEFAULT 0, revision TEXT NOT NULL,
          lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX website_logins_due ON website_logins(next_attempt_at, lease_until);
        PRAGMA user_version = 12;
      `);
      if (version < 13) db.exec(`
        DROP TABLE IF EXISTS website_logins;
        CREATE TABLE notes_vault_settings (
          id TEXT PRIMARY KEY CHECK (id = 'primary'),
          pin_hash TEXT NOT NULL, revision TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE notes_vault_unlocks (
          token_hash TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL REFERENCES admin_sessions(id_hash) ON DELETE CASCADE,
          vault_revision TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE INDEX secure_notes_unlock_expiry ON notes_vault_unlocks(expires_at);
        CREATE TABLE notes_vault_sessions (
          session_hash TEXT PRIMARY KEY REFERENCES admin_sessions(id_hash) ON DELETE CASCADE,
          generation TEXT NOT NULL
        );
        CREATE TABLE notes_vault_attempts (
          id TEXT PRIMARY KEY CHECK (id = 'primary'),
          attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE TABLE secure_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title_ciphertext TEXT NOT NULL, body_ciphertext TEXT NOT NULL,
          revision TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        PRAGMA user_version = 13;
      `);
      if (version < 14) db.exec(`
        DROP TABLE notes_vault_unlocks;
        CREATE TABLE notes_vault_unlocks (
          token_hash TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL,
          credential_fingerprint TEXT NOT NULL,
          vault_revision TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE INDEX secure_notes_unlock_expiry ON notes_vault_unlocks(expires_at);
        PRAGMA user_version = 14;
      `);
      if (version < 15) db.exec(`
        ALTER TABLE telegram_keyword_rules ADD COLUMN show_button INTEGER NOT NULL DEFAULT 1 CHECK (show_button IN (0, 1));
        PRAGMA user_version = 15;
      `);
      if (version < 16) db.exec(`
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_followup_enabled INTEGER NOT NULL DEFAULT 0 CHECK (private_followup_enabled IN (0, 1));
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_followup_message TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_followup_started_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE telegram_promotion_settings ADD COLUMN private_followup_revision TEXT NOT NULL DEFAULT '';
        CREATE TABLE telegram_private_followups (
          chat_id INTEGER PRIMARY KEY,
          revision TEXT NOT NULL DEFAULT '', settings_revision TEXT NOT NULL DEFAULT '',
          customer_update_id INTEGER NOT NULL DEFAULT 0, customer_message_id INTEGER NOT NULL DEFAULT 0,
          customer_at INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'cancelled' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
          attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
          lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '', sent_at INTEGER,
          last_outbound_at INTEGER NOT NULL DEFAULT 0, last_outbound_message_id INTEGER NOT NULL DEFAULT 0,
          opted_out INTEGER NOT NULL DEFAULT 0 CHECK (opted_out IN (0, 1))
        );
        CREATE INDEX telegram_private_followups_due ON telegram_private_followups(status, next_attempt_at, due_at);
        PRAGMA user_version = 16;
      `);
      if (version < 17) {
        db.exec(`
          ALTER TABLE telegram_promotion_settings ADD COLUMN private_updates_enabled INTEGER NOT NULL DEFAULT 0 CHECK (private_updates_enabled IN (0, 1));
          ALTER TABLE telegram_promotion_settings ADD COLUMN private_updates_started_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE telegram_promotion_settings ADD COLUMN private_updates_revision TEXT NOT NULL DEFAULT '';
          ALTER TABLE telegram_private_contacts ADD COLUMN updates_enabled INTEGER NOT NULL DEFAULT 1 CHECK (updates_enabled IN (0, 1));
          ALTER TABLE telegram_private_contacts ADD COLUMN updates_started_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE telegram_promotion_outbox ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE telegram_private_brand_updates (
            brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
            promotion_revision TEXT NOT NULL, user_id INTEGER NOT NULL,
            settings_revision TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
            lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '', sent_at INTEGER, message_id INTEGER,
            PRIMARY KEY (brand_id, promotion_revision, user_id)
          );
          CREATE INDEX telegram_private_brand_updates_due ON telegram_private_brand_updates(status, next_attempt_at);
          CREATE TABLE telegram_private_updates_state (
            id TEXT PRIMARY KEY CHECK (id = 'primary'),
            next_send_at INTEGER NOT NULL DEFAULT 0,
            lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO telegram_private_updates_state (id) VALUES ('primary');
          UPDATE telegram_private_contacts SET updates_enabled = 0 WHERE EXISTS (
            SELECT 1 FROM telegram_private_followups f WHERE f.chat_id = telegram_private_contacts.user_id AND f.opted_out = 1
          );
        `);
        // This owner-requested feature begins with future notices only. Existing
        // outbox rows remain timestamp zero so migration cannot announce history.
        db.prepare(`UPDATE telegram_promotion_settings SET private_updates_enabled = 1,
          private_updates_started_at = ?, private_updates_revision = lower(hex(randomblob(16)))
          WHERE private_enabled = 1 AND chat_bot_token_ciphertext <> ''`)
          .run(Date.now());
        db.exec("PRAGMA user_version = 17;");
      }
      if (version < 18) {
        db.exec(`
          ALTER TABLE telegram_promotion_settings ADD COLUMN relay_enabled INTEGER NOT NULL DEFAULT 0 CHECK (relay_enabled IN (0, 1));
          ALTER TABLE telegram_promotion_settings ADD COLUMN relay_chat_id TEXT NOT NULL DEFAULT '@join365freebonusgroup';
          ALTER TABLE telegram_promotion_settings ADD COLUMN relay_started_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE telegram_promotion_settings ADD COLUMN relay_revision TEXT NOT NULL DEFAULT '';
          CREATE TABLE telegram_relay_state (
            id TEXT PRIMARY KEY CHECK (id = 'primary'),
            revision TEXT NOT NULL DEFAULT '', bot_id INTEGER NOT NULL DEFAULT 0,
            next_offset INTEGER NOT NULL DEFAULT 0, last_polled_at INTEGER NOT NULL DEFAULT 0,
            next_poll_at INTEGER NOT NULL DEFAULT 0,
            poll_lease_id TEXT NOT NULL DEFAULT '', poll_lease_until INTEGER NOT NULL DEFAULT 0,
            send_lease_id TEXT NOT NULL DEFAULT '', send_lease_until INTEGER NOT NULL DEFAULT 0,
            next_send_at INTEGER NOT NULL DEFAULT 0,
            target_chat_id INTEGER NOT NULL DEFAULT 0, target_verified_at INTEGER NOT NULL DEFAULT 0,
            ready_until INTEGER NOT NULL DEFAULT 0,
            skipped_count INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT ''
          );
          INSERT INTO telegram_relay_state (id) VALUES ('primary');
          CREATE TABLE telegram_relay_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_chat_id INTEGER NOT NULL, source_message_id INTEGER NOT NULL,
            media_group_id TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL,
            queued_at INTEGER NOT NULL, revision TEXT NOT NULL,
            media_kind TEXT NOT NULL CHECK (media_kind IN ('photo', 'animation')),
            file_id TEXT NOT NULL, file_unique_id TEXT NOT NULL, caption TEXT NOT NULL,
            has_spoiler INTEGER NOT NULL DEFAULT 0 CHECK (has_spoiler IN (0, 1)),
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
            lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '', sent_at INTEGER, message_id INTEGER,
            UNIQUE (source_chat_id, source_message_id)
          );
          CREATE UNIQUE INDEX telegram_relay_album ON telegram_relay_outbox(source_chat_id, media_group_id) WHERE media_group_id <> '';
          CREATE INDEX telegram_relay_due ON telegram_relay_outbox(status, next_attempt_at);
          CREATE INDEX telegram_relay_fingerprint ON telegram_relay_outbox(fingerprint, queued_at);
        `);
        // Enable the requested relay only for an already configured promotion
        // bot, beginning with new updates after this migration.
        db.prepare(`UPDATE telegram_promotion_settings SET relay_enabled = 1,
          relay_started_at = ?, relay_revision = lower(hex(randomblob(16)))
          WHERE token_ciphertext <> ''`).run(Date.now());
        db.exec("PRAGMA user_version = 18;");
      }
      if (version < 19) {
        db.exec(`
          ALTER TABLE telegram_relay_outbox ADD COLUMN origin TEXT NOT NULL DEFAULT 'bot';
          ALTER TABLE telegram_relay_outbox ADD COLUMN account_generation TEXT NOT NULL DEFAULT '';
          ALTER TABLE telegram_relay_outbox ADD COLUMN media_bytes BLOB;
          ALTER TABLE telegram_relay_outbox ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
          ALTER TABLE telegram_relay_outbox ADD COLUMN visual_hash TEXT NOT NULL DEFAULT '';
          ALTER TABLE telegram_relay_outbox ADD COLUMN media_prepared INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE telegram_relay_media_keys (
            media_key TEXT PRIMARY KEY, outbox_id INTEGER NOT NULL
          );
          CREATE INDEX telegram_relay_media_key_job ON telegram_relay_media_keys(outbox_id);
          INSERT OR IGNORE INTO telegram_relay_media_keys(media_key,outbox_id)
            SELECT 'file:' || media_kind || ':' || file_unique_id, id
            FROM telegram_relay_outbox
            WHERE status IN ('pending','sending','sent','unknown') AND file_unique_id <> ''
            ORDER BY CASE status WHEN 'sent' THEN 0 WHEN 'unknown' THEN 1 ELSE 2 END,id;
          UPDATE telegram_relay_outbox SET status='cancelled'
            WHERE status='pending' AND EXISTS(SELECT 1 FROM telegram_relay_media_keys k
              WHERE k.media_key='file:' || telegram_relay_outbox.media_kind || ':' || telegram_relay_outbox.file_unique_id
                AND k.outbox_id<>telegram_relay_outbox.id);
          PRAGMA user_version = 19;
        `);
      }
      if (version < 20) {
        const oldSequence = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name='telegram_relay_outbox'").get() as { seq: number } | undefined)?.seq || 0;
        // Widen only the media-kind constraint. Preserve every job ID, lease,
        // binary payload and permanent identity key while adding video MIME.
        db.exec(`
          CREATE TABLE telegram_relay_outbox_v20 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_chat_id INTEGER NOT NULL, source_message_id INTEGER NOT NULL,
            media_group_id TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL,
            queued_at INTEGER NOT NULL, revision TEXT NOT NULL,
            media_kind TEXT NOT NULL CHECK (media_kind IN ('photo','animation','video')),
            file_id TEXT NOT NULL, file_unique_id TEXT NOT NULL, caption TEXT NOT NULL,
            has_spoiler INTEGER NOT NULL DEFAULT 0 CHECK (has_spoiler IN (0,1)),
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','unknown','cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
            lease_id TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '', sent_at INTEGER, message_id INTEGER,
            origin TEXT NOT NULL DEFAULT 'bot', account_generation TEXT NOT NULL DEFAULT '',
            media_bytes BLOB, content_hash TEXT NOT NULL DEFAULT '', visual_hash TEXT NOT NULL DEFAULT '',
            media_prepared INTEGER NOT NULL DEFAULT 0, mime_type TEXT NOT NULL DEFAULT '',
            UNIQUE(source_chat_id,source_message_id)
          );
          INSERT INTO telegram_relay_outbox_v20
            (id,source_chat_id,source_message_id,media_group_id,fingerprint,queued_at,revision,media_kind,file_id,file_unique_id,
             caption,has_spoiler,status,attempts,next_attempt_at,lease_id,lease_until,last_error,sent_at,message_id,
             origin,account_generation,media_bytes,content_hash,visual_hash,media_prepared)
            SELECT id,source_chat_id,source_message_id,media_group_id,fingerprint,queued_at,revision,media_kind,file_id,file_unique_id,
             caption,has_spoiler,status,attempts,next_attempt_at,lease_id,lease_until,last_error,sent_at,message_id,
             origin,account_generation,media_bytes,content_hash,visual_hash,media_prepared FROM telegram_relay_outbox;
          DROP TABLE telegram_relay_outbox;
          ALTER TABLE telegram_relay_outbox_v20 RENAME TO telegram_relay_outbox;
          CREATE UNIQUE INDEX telegram_relay_album ON telegram_relay_outbox(source_chat_id,media_group_id) WHERE media_group_id<>'';
          CREATE INDEX telegram_relay_due ON telegram_relay_outbox(status,next_attempt_at);
          CREATE INDEX telegram_relay_fingerprint ON telegram_relay_outbox(fingerprint,queued_at);
          PRAGMA user_version=20;
        `);
        db.prepare("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='telegram_relay_outbox'").run(oldSequence);
        db.prepare("INSERT INTO sqlite_sequence(name,seq) SELECT 'telegram_relay_outbox',? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='telegram_relay_outbox')").run(oldSequence);
      }
      if (version < 21) {
        // An empty sentinel marks legacy jobs whose original formatting was
        // never captured. New plain captions explicitly store JSON [].
        db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN caption_entities TEXT NOT NULL DEFAULT ''; PRAGMA user_version=21;");
      }
      if (version < 22) {
        // An edit changes an existing post, never creates another media send.
        // Persist the attempt before the network request so a crash or timeout
        // cannot turn caption repair into a repeated edit/send loop.
        db.exec(`
          ALTER TABLE telegram_relay_outbox ADD COLUMN caption_edit_attempted_at INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE telegram_relay_outbox ADD COLUMN caption_edit_outcome TEXT NOT NULL DEFAULT '';
          CREATE INDEX telegram_relay_caption_edits ON telegram_relay_outbox(revision,sent_at,id)
            WHERE status='sent' AND caption_edit_attempted_at=0 AND last_error<>'';
          PRAGMA user_version=22;
        `);
      }
      if (version < 23) {
        // Different captioned media in the same album are independent posts.
        // Exact media identities and source message IDs still prevent repeats.
        db.exec(`
          DROP INDEX telegram_relay_album;
          CREATE INDEX telegram_relay_album ON telegram_relay_outbox(source_chat_id,media_group_id)
            WHERE media_group_id<>'';
          PRAGMA user_version=23;
        `);
      }
      if (version < 24) {
        // Retain every historical identity and owner, now scoped to Malaysia
        // calendar dates. Existing source-message uniqueness and queues stay
        // untouched; changing the date never replays a previous source post.
        db.exec(`
          CREATE TABLE telegram_relay_media_keys_v24 (
            day_key TEXT NOT NULL, media_key TEXT NOT NULL, outbox_id INTEGER NOT NULL,
            PRIMARY KEY(day_key,media_key)
          );
          INSERT INTO telegram_relay_media_keys_v24(day_key,media_key,outbox_id)
            SELECT COALESCE(strftime('%Y-%m-%d',
              (CASE WHEN o.status='sent' AND typeof(o.sent_at)='integer' AND o.sent_at>0 THEN o.sent_at
                WHEN typeof(o.queued_at)='integer' AND o.queued_at>0 THEN o.queued_at ELSE 0 END)/1000,
              'unixepoch','+8 hours'),'1970-01-01'), k.media_key,k.outbox_id
            FROM telegram_relay_media_keys k LEFT JOIN telegram_relay_outbox o ON o.id=k.outbox_id;
          INSERT OR IGNORE INTO telegram_relay_media_keys_v24(day_key,media_key,outbox_id)
            SELECT COALESCE(strftime('%Y-%m-%d',o.lease_until/1000,'unixepoch','+8 hours'),'1970-01-01'),
              k.media_key,k.outbox_id
            FROM telegram_relay_media_keys k JOIN telegram_relay_outbox o ON o.id=k.outbox_id
            WHERE o.status='sending' AND typeof(o.lease_until)='integer' AND o.lease_until>0;
          DROP TABLE telegram_relay_media_keys;
          ALTER TABLE telegram_relay_media_keys_v24 RENAME TO telegram_relay_media_keys;
          CREATE INDEX telegram_relay_media_key_job ON telegram_relay_media_keys(outbox_id);
          PRAGMA user_version=24;
        `);
      }
      if (version < 25) {
        // One independently verified preflight recovery is allowed per post.
        // Counting it before any read keeps restarts from reopening the same
        // invalid record indefinitely; actual edit attempts remain terminal.
        db.exec(`
          ALTER TABLE telegram_relay_outbox ADD COLUMN caption_edit_recheck_count INTEGER NOT NULL DEFAULT 0;
          PRAGMA user_version=25;
        `);
      }
      if (version < 26) db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_join_gate_settings (
          id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,target_chat_id INTEGER NOT NULL DEFAULT 0,
          target_title TEXT NOT NULL DEFAULT '',requirements TEXT NOT NULL DEFAULT '[]',revision TEXT NOT NULL DEFAULT '',
          token_hash TEXT NOT NULL DEFAULT '',bot_id INTEGER NOT NULL DEFAULT 0,invite_link TEXT NOT NULL DEFAULT '',started_at INTEGER NOT NULL DEFAULT 0,
          last_checked_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
          lease_id TEXT NOT NULL DEFAULT '',lease_until INTEGER NOT NULL DEFAULT 0,next_run_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_join_gate_members (
          target_chat_id INTEGER NOT NULL,user_id INTEGER NOT NULL,revision TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending',blocked_by_gate INTEGER NOT NULL DEFAULT 0,ban_until INTEGER NOT NULL DEFAULT 0,
          checked_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(target_chat_id,user_id)
        );
        CREATE TABLE IF NOT EXISTS telegram_join_gate_jobs (
          user_id INTEGER PRIMARY KEY,revision TEXT NOT NULL,request_pending INTEGER NOT NULL DEFAULT 0,
          notify_pending INTEGER NOT NULL DEFAULT 0,notification_attempted INTEGER NOT NULL DEFAULT 0,
          callback_id TEXT NOT NULL DEFAULT '',sequence INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
          lease_id TEXT NOT NULL DEFAULT '',lease_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_join_gate_candidates (
          chat_id INTEGER PRIMARY KEY,title TEXT NOT NULL,token_hash TEXT NOT NULL,verified_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS telegram_join_gate_discovery (
          chat_id INTEGER PRIMARY KEY,requested_by INTEGER NOT NULL DEFAULT 0,token_hash TEXT NOT NULL,
          queued_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_join_gate_events (
          token_hash TEXT NOT NULL,update_id INTEGER NOT NULL,created_at INTEGER NOT NULL,
          PRIMARY KEY(token_hash,update_id)
        );
        CREATE INDEX IF NOT EXISTS telegram_join_gate_member_check ON telegram_join_gate_members(revision,state,checked_at);
        CREATE INDEX IF NOT EXISTS telegram_join_gate_job_due ON telegram_join_gate_jobs(status,next_attempt_at);
        PRAGMA user_version=26;
      `);
      if (version < 27) {
        const columns = db.prepare("PRAGMA table_info(telegram_relay_outbox)").all() as { name: string }[];
        if (!columns.some(column => column.name === "source_version")) db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN source_version INTEGER NOT NULL DEFAULT 0");
        if (!columns.some(column => column.name === "source_content_hash")) db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN source_content_hash TEXT NOT NULL DEFAULT ''");
        db.exec(`
          CREATE TABLE IF NOT EXISTS telegram_personal_source_posts (
            source_chat_id INTEGER NOT NULL,source_message_id INTEGER NOT NULL,account_generation TEXT NOT NULL,
            relay_revision TEXT NOT NULL,selected_at INTEGER NOT NULL,source_date INTEGER NOT NULL,
            media_id_hash TEXT NOT NULL,revision_hash TEXT NOT NULL DEFAULT '',checked_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(source_chat_id,source_message_id)
          );
          CREATE INDEX IF NOT EXISTS telegram_personal_source_posts_due ON telegram_personal_source_posts(source_chat_id,checked_at,source_message_id);
          CREATE TABLE IF NOT EXISTS telegram_personal_source_scopes (
            source_chat_id INTEGER PRIMARY KEY,account_generation TEXT NOT NULL,relay_revision TEXT NOT NULL,
            selected_at INTEGER NOT NULL,bootstrapped_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS telegram_relay_source_edits (
            id INTEGER PRIMARY KEY AUTOINCREMENT,outbox_id INTEGER NOT NULL REFERENCES telegram_relay_outbox(id),
            source_version INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
            caption TEXT NOT NULL,caption_entities TEXT NOT NULL,baseline_caption TEXT NOT NULL,baseline_entities TEXT NOT NULL,
            attempted_at INTEGER NOT NULL DEFAULT 0,outcome TEXT NOT NULL DEFAULT '',lease_id TEXT NOT NULL DEFAULT '',
            lease_until INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,
            last_error TEXT NOT NULL DEFAULT '',preflight_waits INTEGER NOT NULL DEFAULT 0,
            UNIQUE(outbox_id,source_version)
          );
          CREATE INDEX IF NOT EXISTS telegram_relay_source_edits_due ON telegram_relay_source_edits(status,next_attempt_at,id);
          PRAGMA user_version=27;
        `);
      }
      if (version < 28) {
        const columns = db.prepare("PRAGMA table_info(telegram_relay_outbox)").all() as { name: string }[];
        if (!columns.some(column => column.name === "caption_metadata_recovery_count")) {
          db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN caption_metadata_recovery_count INTEGER NOT NULL DEFAULT 0");
        }
        db.exec("PRAGMA user_version=28");
      }
      if (version < 29) db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_hot_video_settings (
          id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,target_chat_id INTEGER NOT NULL DEFAULT 0,
          target_title TEXT NOT NULL DEFAULT '',interval_hours INTEGER NOT NULL DEFAULT 6,next_run_at INTEGER NOT NULL DEFAULT 0,
          revision TEXT NOT NULL DEFAULT '',token_hash TEXT NOT NULL DEFAULT '',bot_id INTEGER NOT NULL DEFAULT 0,
          verified_at INTEGER NOT NULL DEFAULT 0,last_checked_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
          last_auto_order INTEGER NOT NULL DEFAULT 0,lease_id TEXT NOT NULL DEFAULT '',lease_until INTEGER NOT NULL DEFAULT 0,
          next_send_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_hot_videos (
          id TEXT PRIMARY KEY,title TEXT NOT NULL,original_name TEXT NOT NULL,file_name TEXT NOT NULL,
          bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,sort_order INTEGER NOT NULL,
          created_at INTEGER NOT NULL,last_sent_at INTEGER NOT NULL DEFAULT 0,deleted_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_hot_video_uploads (
          id TEXT PRIMARY KEY,bytes INTEGER NOT NULL,created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS telegram_hot_video_jobs (
          id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,video_id TEXT NOT NULL REFERENCES telegram_hot_videos(id),
          kind TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',run_at INTEGER NOT NULL,created_at INTEGER NOT NULL,
          settings_revision TEXT NOT NULL,target_chat_id INTEGER NOT NULL,token_hash TEXT NOT NULL,bot_id INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT NOT NULL DEFAULT '',
          lease_until INTEGER NOT NULL DEFAULT 0,dispatch_started_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
          sent_at INTEGER NOT NULL DEFAULT 0,message_id INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS telegram_hot_video_jobs_due ON telegram_hot_video_jobs(status,next_attempt_at,run_at);
        CREATE INDEX IF NOT EXISTS telegram_hot_videos_rotation ON telegram_hot_videos(deleted_at,active,sort_order);
        PRAGMA user_version=29;
      `);
      if (version < 30) db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_hot_video_upload_sessions (
          id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,title TEXT NOT NULL,original_name TEXT NOT NULL,
          bytes INTEGER NOT NULL,received_bytes INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'uploading',lease_id TEXT NOT NULL DEFAULT '',lease_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_hot_video_upload_chunks (
          upload_id TEXT NOT NULL REFERENCES telegram_hot_video_upload_sessions(id),offset INTEGER NOT NULL,bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(upload_id,offset)
        );
        CREATE INDEX IF NOT EXISTS telegram_hot_video_upload_sessions_expiry ON telegram_hot_video_upload_sessions(state,updated_at,lease_until);
        PRAGMA user_version=30;
      `);
      if (version < 31) db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_hot_video_bot_sessions (
          bot_id INTEGER PRIMARY KEY,token_hash TEXT NOT NULL,application_revision TEXT NOT NULL,
          session_ciphertext TEXT NOT NULL,updated_at INTEGER NOT NULL
        );
        PRAGMA user_version=31;
      `);
      if (version < 32) {
        // Replay-safe additions preserve all previous scheduler and relay state.
        const addColumns = (table: string, entries: [string,string][]) => {
          const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(c=>c.name));
          for (const [name,definition] of entries) if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        };
        addColumns("telegram_hot_video_settings", [["mark_source_used","INTEGER NOT NULL DEFAULT 1"]]);
        addColumns("telegram_hot_videos", [
          ["origin","TEXT NOT NULL DEFAULT 'upload'"],["source_chat_id","INTEGER NOT NULL DEFAULT 0"],
          ["source_message_id","INTEGER NOT NULL DEFAULT 0"],["source_document_id","TEXT NOT NULL DEFAULT ''"],
          ["source_title","TEXT NOT NULL DEFAULT ''"],["source_date","INTEGER NOT NULL DEFAULT 0"],
        ]);
        addColumns("telegram_hot_video_jobs", [
          ["consumption_key","TEXT NOT NULL DEFAULT ''"],["marker_status","TEXT NOT NULL DEFAULT 'none'"],
          ["marker_attempts","INTEGER NOT NULL DEFAULT 0"],["marker_dispatch_started_at","INTEGER NOT NULL DEFAULT 0"],
          ["marker_next_attempt_at","INTEGER NOT NULL DEFAULT 0"],["marker_message_id","INTEGER NOT NULL DEFAULT 0"],
          ["marker_error","TEXT NOT NULL DEFAULT ''"],
        ]);
        db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS telegram_hot_video_source_reference ON telegram_hot_videos(source_chat_id,source_message_id) WHERE origin='channel';
          CREATE TABLE IF NOT EXISTS telegram_hot_video_sources (
            chat_id INTEGER PRIMARY KEY,title TEXT NOT NULL DEFAULT '',username TEXT NOT NULL DEFAULT '',selected INTEGER NOT NULL DEFAULT 0,
            revision TEXT NOT NULL DEFAULT '',backfill_before_id INTEGER NOT NULL DEFAULT 0,last_message_id INTEGER NOT NULL DEFAULT 0,
            backfill_done INTEGER NOT NULL DEFAULT 0,last_synced_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',next_attempt_at INTEGER NOT NULL DEFAULT 0,
            token_hash TEXT NOT NULL DEFAULT '',verified_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE UNIQUE INDEX IF NOT EXISTS telegram_hot_video_once_use ON telegram_hot_video_jobs(consumption_key)
            WHERE consumption_key<>'' AND status IN ('pending','sending','sent','unknown');
          CREATE INDEX IF NOT EXISTS telegram_hot_video_marker_due ON telegram_hot_video_jobs(status,marker_status,marker_next_attempt_at);
          PRAGMA user_version=32;
        `);
      }
      if (version < 33) {
        const columns = db.prepare("PRAGMA table_info(telegram_hot_video_sources)").all() as {name:string}[];
        if (!columns.some(column=>column.name==="scan_version")) db.exec("ALTER TABLE telegram_hot_video_sources ADD COLUMN scan_version INTEGER NOT NULL DEFAULT 0");
        db.exec(`CREATE TABLE IF NOT EXISTS telegram_hot_video_runtime (
          id TEXT PRIMARY KEY,owner_id TEXT NOT NULL DEFAULT '',heartbeat_at INTEGER NOT NULL DEFAULT 0,
          last_tick_at INTEGER NOT NULL DEFAULT 0,last_completed_at INTEGER NOT NULL DEFAULT 0,
          scan_heartbeat_at INTEGER NOT NULL DEFAULT 0,scan_started_at INTEGER NOT NULL DEFAULT 0,last_scan_at INTEGER NOT NULL DEFAULT 0,
          phase TEXT NOT NULL DEFAULT 'starting',scan_phase TEXT NOT NULL DEFAULT 'idle',last_error TEXT NOT NULL DEFAULT ''
        );
        INSERT OR IGNORE INTO telegram_hot_video_runtime(id) VALUES('primary');
        PRAGMA user_version=33;`);
      }
      if (version < 34) db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_scheduled_message_plans (
          id TEXT PRIMARY KEY,revision TEXT NOT NULL,name TEXT NOT NULL,text TEXT NOT NULL,times_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),next_run_at INTEGER NOT NULL DEFAULT 0,
          last_run_at INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS telegram_scheduled_message_plans_due ON telegram_scheduled_message_plans(deleted_at,enabled,next_run_at);
        CREATE TABLE IF NOT EXISTS telegram_scheduled_message_targets (
          target_key TEXT PRIMARY KEY,chat_id INTEGER NOT NULL DEFAULT 0,title TEXT NOT NULL,ready INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',verified_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS telegram_scheduled_message_runtime (
          id TEXT PRIMARY KEY,token_hash TEXT NOT NULL DEFAULT '',bot_id INTEGER NOT NULL DEFAULT 0,hot_chat_id INTEGER NOT NULL DEFAULT 0,
          next_verify_at INTEGER NOT NULL DEFAULT 0,owner_id TEXT NOT NULL DEFAULT '',lease_id TEXT NOT NULL DEFAULT '',lease_until INTEGER NOT NULL DEFAULT 0,
          heartbeat_at INTEGER NOT NULL DEFAULT 0,last_tick_at INTEGER NOT NULL DEFAULT 0,last_completed_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT ''
        );
        INSERT OR IGNORE INTO telegram_scheduled_message_runtime(id) VALUES('primary');
        CREATE TABLE IF NOT EXISTS telegram_scheduled_message_deliveries (
          id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES telegram_scheduled_message_plans(id),plan_revision TEXT NOT NULL,
          plan_name TEXT NOT NULL,text TEXT NOT NULL,run_at INTEGER NOT NULL,target_key TEXT NOT NULL,target_chat_id INTEGER NOT NULL,
          target_title TEXT NOT NULL,token_hash TEXT NOT NULL,bot_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,lease_id TEXT NOT NULL DEFAULT '',
          lease_until INTEGER NOT NULL DEFAULT 0,dispatch_started_at INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '',
          sent_at INTEGER NOT NULL DEFAULT 0,message_id INTEGER NOT NULL DEFAULT 0,
          UNIQUE(plan_id,run_at,target_key)
        );
        CREATE INDEX IF NOT EXISTS telegram_scheduled_message_deliveries_due ON telegram_scheduled_message_deliveries(status,next_attempt_at,run_at);
        PRAGMA user_version=34;
      `);
      if (version < 35) {
        const columns = db.prepare("PRAGMA table_info(telegram_promotion_settings)").all() as { name: string }[];
        if (!columns.some(column => column.name === "relay_caption_watch_enabled")) {
          db.exec("ALTER TABLE telegram_promotion_settings ADD COLUMN relay_caption_watch_enabled INTEGER NOT NULL DEFAULT 1 CHECK(relay_caption_watch_enabled IN (0,1))");
        }
        if (!columns.some(column => column.name === "relay_caption_watch_interval_seconds")) {
          db.exec("ALTER TABLE telegram_promotion_settings ADD COLUMN relay_caption_watch_interval_seconds INTEGER NOT NULL DEFAULT 30 CHECK(relay_caption_watch_interval_seconds IN (30,60,180,300))");
        }
        const relayColumns = db.prepare("PRAGMA table_info(telegram_relay_outbox)").all() as { name: string }[];
        for (const [name, definition] of [
          ["caption_watch_checked_at", "INTEGER NOT NULL DEFAULT 0"],
          ["caption_watch_next_at", "INTEGER NOT NULL DEFAULT 0"],
          ["caption_watch_outcome", "TEXT NOT NULL DEFAULT ''"],
          ["caption_watch_last_error", "TEXT NOT NULL DEFAULT ''"],
          ["caption_watch_edit_attempted_at", "INTEGER NOT NULL DEFAULT 0"],
          ["caption_watch_source_version", "INTEGER NOT NULL DEFAULT -1"],
          ["caption_watch_media_id", "TEXT NOT NULL DEFAULT ''"],
        ]) {
          if (!relayColumns.some(column => column.name === name)) db.exec(`ALTER TABLE telegram_relay_outbox ADD COLUMN ${name} ${definition}`);
        }
        db.exec("PRAGMA user_version=35");
      }
      if (version < 36) {
        const columns = db.prepare("PRAGMA table_info(telegram_promotion_settings)").all() as { name: string }[];
        if (!columns.some(column => column.name === "relay_caption_serial_enabled")) db.exec("ALTER TABLE telegram_promotion_settings ADD COLUMN relay_caption_serial_enabled INTEGER NOT NULL DEFAULT 1 CHECK(relay_caption_serial_enabled IN (0,1))");
        const stateColumns = db.prepare("PRAGMA table_info(telegram_relay_state)").all() as { name: string }[];
        if (!stateColumns.some(column => column.name === "bot_updates_drained_at")) db.exec("ALTER TABLE telegram_relay_state ADD COLUMN bot_updates_drained_at INTEGER NOT NULL DEFAULT 0");
        if (!stateColumns.some(column => column.name === "bot_updates_gap")) db.exec("ALTER TABLE telegram_relay_state ADD COLUMN bot_updates_gap INTEGER NOT NULL DEFAULT 0 CHECK(bot_updates_gap IN (0,1))");
        db.exec(`CREATE TABLE IF NOT EXISTS telegram_relay_caption_watch_cycle (
          id TEXT PRIMARY KEY CHECK(id='primary'),relay_revision TEXT NOT NULL DEFAULT '',target_chat_id INTEGER NOT NULL DEFAULT 0,
          account_generation TEXT NOT NULL DEFAULT '',cycle_number INTEGER NOT NULL DEFAULT 0,cycle_started_at INTEGER NOT NULL DEFAULT 0,
          cycle_finished_at INTEGER NOT NULL DEFAULT 0,cycle_ceiling_id INTEGER NOT NULL DEFAULT 0,cursor_id INTEGER NOT NULL DEFAULT 0,
          current_outbox_id INTEGER NOT NULL DEFAULT 0,current_started_at INTEGER NOT NULL DEFAULT 0,next_cycle_at INTEGER NOT NULL DEFAULT 0,
          retry_at INTEGER NOT NULL DEFAULT 0,completed_count INTEGER NOT NULL DEFAULT 0,last_reason TEXT NOT NULL DEFAULT ''
        ); PRAGMA user_version=36;`);
      }
      if (version < 37) db.exec(`CREATE TABLE IF NOT EXISTS telegram_relay_caption_watch_windows (
        relay_revision TEXT NOT NULL,target_chat_id INTEGER NOT NULL,account_generation TEXT NOT NULL,
        outbox_id INTEGER NOT NULL,source_version INTEGER NOT NULL,started_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
        next_check_at INTEGER NOT NULL,retry_at INTEGER NOT NULL DEFAULT 0,attempt_started_at INTEGER NOT NULL DEFAULT 0,
        check_count INTEGER NOT NULL DEFAULT 0,verified_count INTEGER NOT NULL DEFAULT 0,last_verified_at INTEGER NOT NULL DEFAULT 0,
        last_reason TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY(relay_revision,target_chat_id,account_generation,outbox_id,source_version)
      );
      CREATE INDEX IF NOT EXISTS telegram_relay_caption_watch_windows_due ON telegram_relay_caption_watch_windows
        (relay_revision,target_chat_id,account_generation,status,next_check_at,retry_at);
      PRAGMA user_version=37;`);
      if (version < 38) {
        const planColumns = db.prepare("PRAGMA table_info(telegram_scheduled_message_plans)").all() as { name: string }[];
        for (const name of ["calendar_date", "target_keys_json", "media_id"]) {
          if (!planColumns.some(column => column.name === name)) {
            db.exec(`ALTER TABLE telegram_scheduled_message_plans ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
          }
        }
        const deliveryColumns = db.prepare("PRAGMA table_info(telegram_scheduled_message_deliveries)").all() as { name: string }[];
        if (!deliveryColumns.some(column => column.name === "media_id")) {
          db.exec("ALTER TABLE telegram_scheduled_message_deliveries ADD COLUMN media_id TEXT NOT NULL DEFAULT ''");
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS telegram_scheduled_message_channels (
            target_key TEXT PRIMARY KEY,revision TEXT NOT NULL,title TEXT NOT NULL,address TEXT NOT NULL,
            deleted_at INTEGER NOT NULL DEFAULT 0
          );
          CREATE UNIQUE INDEX IF NOT EXISTS telegram_scheduled_message_channels_address ON telegram_scheduled_message_channels(address) WHERE deleted_at=0;
          CREATE TABLE IF NOT EXISTS telegram_scheduled_message_media (
            id TEXT PRIMARY KEY,kind TEXT NOT NULL,name TEXT NOT NULL,bytes INTEGER NOT NULL,mime TEXT NOT NULL,created_at INTEGER NOT NULL
          );
          PRAGMA user_version=38;
        `);
      }
      if (version < 39) db.exec(`
        UPDATE telegram_relay_caption_watch_windows
        SET expires_at=started_at+3600000
        WHERE status='active' AND expires_at-started_at=1200000;
        PRAGMA user_version=39;
      `);
      if (version < 40) {
        // Imported/restored databases may already contain the additive column.
        const columns = db.prepare("PRAGMA table_info(telegram_relay_outbox)").all() as { name: string }[];
        if (!columns.some(column => column.name === "source_selected_at")) {
          db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN source_selected_at INTEGER NOT NULL DEFAULT 0");
        }
        db.exec(`
          UPDATE telegram_relay_outbox SET status='cancelled',lease_id='',lease_until=0,media_bytes=NULL
          WHERE status='pending' AND (origin<>'account' OR source_selected_at=0);
          UPDATE telegram_relay_source_edits SET status='superseded',outcome='source_inactive'
          WHERE status='pending' AND outbox_id IN (SELECT id FROM telegram_relay_outbox
            WHERE origin<>'account' OR (status='cancelled' AND source_selected_at=0));
          PRAGMA user_version=40;
        `);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // The Game Tips schedule extends the queue without changing the legacy
  // migration level. Older binaries can still read ordinary scheduled plans.
  const hasColumn = (table: string, field: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
    .some(column => column.name === field);
  // Publishing new media and checking previously delivered captions have separate leases.
  if (!hasColumn("telegram_relay_state", "caption_lease_id")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasColumn("telegram_relay_state", "caption_lease_id")) db.exec(`
        ALTER TABLE telegram_relay_state ADD COLUMN caption_lease_id TEXT NOT NULL DEFAULT '';
        ALTER TABLE telegram_relay_state ADD COLUMN caption_lease_until INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE telegram_relay_state ADD COLUMN next_caption_at INTEGER NOT NULL DEFAULT 0;
        UPDATE telegram_relay_state SET caption_lease_id=send_lease_id,caption_lease_until=send_lease_until,next_caption_at=next_send_at;
      `);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  const plansTable = "telegram_scheduled_message_plans", deliveriesTable = "telegram_scheduled_message_deliveries";
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='telegram_game_tip_slots'").get()
    || !hasColumn(plansTable, "game_tips_caption_preset_id") || !hasColumn(deliveriesTable, "game_tips_provider")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasColumn(plansTable, "game_tips_provider")) {
        db.exec("ALTER TABLE telegram_scheduled_message_plans ADD COLUMN game_tips_provider TEXT NOT NULL DEFAULT ''");
      }
      if (!hasColumn(plansTable, "game_tips_caption_preset_id")) {
        db.exec("ALTER TABLE telegram_scheduled_message_plans ADD COLUMN game_tips_caption_preset_id TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_game_tip_slots (
          plan_id TEXT NOT NULL REFERENCES telegram_scheduled_message_plans(id),
          plan_revision TEXT NOT NULL,run_at INTEGER NOT NULL,provider_key TEXT NOT NULL,selection_json TEXT NOT NULL,
          PRIMARY KEY(plan_id,run_at,plan_revision)
        );
        CREATE INDEX IF NOT EXISTS telegram_game_tip_slots_provider ON telegram_game_tip_slots(provider_key,run_at);
      `);
      if (!hasColumn(deliveriesTable, "game_tips_provider")) db.exec(`
        ALTER TABLE telegram_scheduled_message_deliveries ADD COLUMN game_tips_provider TEXT NOT NULL DEFAULT '';
        UPDATE telegram_scheduled_message_deliveries AS delivery
        SET game_tips_provider=COALESCE(
          (SELECT CASE WHEN json_valid(slot.selection_json) THEN json_extract(slot.selection_json,'$.provider') END
            FROM telegram_game_tip_slots slot WHERE slot.plan_id=delivery.plan_id
              AND slot.plan_revision=delivery.plan_revision AND slot.run_at=delivery.run_at),
          (SELECT plan.game_tips_provider FROM telegram_scheduled_message_plans plan
            WHERE plan.id=delivery.plan_id AND plan.revision=delivery.plan_revision),
          ''
        );
        CREATE INDEX IF NOT EXISTS telegram_scheduled_message_game_tips_history
          ON telegram_scheduled_message_deliveries(run_at DESC,target_key,id) WHERE game_tips_provider<>'';
        CREATE INDEX IF NOT EXISTS telegram_scheduled_message_regular_history
          ON telegram_scheduled_message_deliveries(run_at DESC,target_key,id) WHERE game_tips_provider='';
      `);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  if (!hasColumn("telegram_relay_outbox", "album_source_ids")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasColumn("telegram_relay_outbox", "album_source_ids")) {
        db.exec("ALTER TABLE telegram_relay_outbox ADD COLUMN album_source_ids TEXT NOT NULL DEFAULT ''");
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // The brand editor may open before the withdrawal worker initializes.
  if (!hasColumn("brands", "withdrawal_url")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasColumn("brands", "withdrawal_url")) db.exec("ALTER TABLE brands ADD COLUMN withdrawal_url TEXT");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  migrated.add(db);
}

export function getSqlite(): DatabaseSync {
  const directory = getDataDirectory();
  const filename = path.join(directory, "directory.sqlite");
  databases.__directorySqlite ??= new Map();
  const existing = databases.__directorySqlite.get(filename);
  if (existing) { migrate(existing); return existing; }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  try {
    chmodSync(filename, 0o600);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    migrate(db);
  } catch (error) { db.close(); throw error; }
  databases.__directorySqlite.set(filename, db);
  return db;
}

