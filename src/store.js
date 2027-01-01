import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { scrubText, stripAnsi, ensureGitignore } from './scrub.js';
import { loadProjectConfig } from './config.js';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const SCHEMA_VERSION = 2;

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export function hashText(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

export function hashFile(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return hashText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function buildFtsQuery(rawQuery, operator = 'AND') {
  const tokens = String(rawQuery || '').match(/[A-Za-z0-9_]+/g);
  if (!tokens || tokens.length === 0) return '';
  const unique = [...new Set(tokens.slice(0, 12))];
  return unique.map((tok) => `"${tok}"`).join(` ${operator} `);
}

export class SavedStateStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.dir = path.join(this.root, '.savedstate');
    this.dbPath = path.join(this.dir, 'state.db');
    this.config = loadProjectConfig(this.root);
    this.ftsEnabled = false;
    this.insertCount = 0;
    fs.mkdirSync(this.dir, { recursive: true });
    ensureGitignore(this.root);
    this.db = new DatabaseSync(this.dbPath);
    this.setup();
  }

  withRetry(fn) {
    let attempt = 0;
    while (true) {
      try {
        return fn();
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const errcode = Number(err && err.errcode);
        const lowCode = Number.isFinite(errcode) ? errcode & 0xff : -1;
        const numericBusy = lowCode === 5 || lowCode === 6;
        const busy =
          numericBusy ||
          msg.includes('SQLITE_BUSY') ||
          msg.includes('SQLITE_LOCKED') ||
          msg.includes('database is locked') ||
          msg.includes('database table is locked');
        if (!busy || attempt >= 8) throw err;
        attempt++;
        sleepSync(20 * attempt);
      }
    }
  }

  runImmediate(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  setup() {
    this.withRetry(() => {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS slots (
          slot_key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          rejected_json TEXT NOT NULL DEFAULT '[]',
          watch_file TEXT,
          file_hash TEXT,
          origin TEXT NOT NULL DEFAULT 'human',
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dead_ends (
          error_hash TEXT PRIMARY KEY,
          signature TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 1,
          banned INTEGER NOT NULL DEFAULT 0,
          last_seen INTEGER NOT NULL,
          last_attempt_ts INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS verify_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          command TEXT NOT NULL,
          locked_files_json TEXT NOT NULL DEFAULT '{}',
          last_pass_ts INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS heartbeats (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          action TEXT NOT NULL,
          detail TEXT NOT NULL,
          ts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY,
          cli_name TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER NOT NULL DEFAULT 0,
          rollover_reason TEXT NOT NULL DEFAULT '',
          peak_tokens INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_pages_session ON pages(session_id);
      `);
    });

    this.migrate();

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
          content,
          content='pages',
          content_rowid='id'
        );
      `);
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
  }

  migrate() {
    this.withRetry(() => {
      const verRow = this.db.prepare('PRAGMA user_version').get();
      const currentVer = verRow ? Number(verRow.user_version) || 0 : 0;
      if (currentVer >= SCHEMA_VERSION) return;

      const cols = this.db.prepare('PRAGMA table_info(dead_ends)').all().map((c) => c.name);
      if (!cols.includes('last_attempt_ts')) {
        this.db.exec('ALTER TABLE dead_ends ADD COLUMN last_attempt_ts INTEGER NOT NULL DEFAULT 0;');
      }
      if (!cols.includes('expires_at')) {
        this.db.exec('ALTER TABLE dead_ends ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;');
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  }

  setHumanSlot(key, value, watchFile = null, options = {}) {
    const cleanKey = String(key).trim().toLowerCase();
    const cleanVal = scrubText(String(value).trim());
    if (!cleanKey || !cleanVal) {
      throw new Error('Slot key and value are required');
    }

    return this.withRetry(() => this.runImmediate(() => {
      const existing = this.db
        .prepare('SELECT value, rejected_json, watch_file, file_hash FROM slots WHERE slot_key = ?')
        .get(cleanKey);

      let rejected = [];
      if (existing) {
        rejected = JSON.parse(existing.rejected_json || '[]');
        if (existing.value !== cleanVal && !rejected.includes(existing.value)) {
          rejected.push(existing.value);
        }
        rejected = rejected.filter((item) => item !== cleanVal);
      }

      let nextWatch = existing ? existing.watch_file : null;
      if (options.unwatch) {
        nextWatch = null;
      } else if (watchFile) {
        const resolved = path.resolve(this.root, watchFile);
        const rel = path.relative(this.root, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(`Watch file must be inside project root: ${watchFile}`);
        }
        nextWatch = rel;
      }

      const nextHash = nextWatch ? hashFile(path.join(this.root, nextWatch)) : null;

      this.db.prepare(`
        INSERT INTO slots (slot_key, value, rejected_json, watch_file, file_hash, origin, updated_at)
        VALUES (?, ?, ?, ?, ?, 'human', ?)
        ON CONFLICT(slot_key) DO UPDATE SET
          value = excluded.value,
          rejected_json = excluded.rejected_json,
          watch_file = excluded.watch_file,
          file_hash = excluded.file_hash,
          origin = 'human',
          updated_at = excluded.updated_at
      `).run(cleanKey, cleanVal, JSON.stringify(rejected), nextWatch, nextHash, Date.now());

      return { key: cleanKey, value: cleanVal, rejected, watchFile: nextWatch, fileHash: nextHash };
    }));
  }

  unpinSlot(key) {
    const cleanKey = String(key).trim().toLowerCase();
    return this.withRetry(() => {
      const res = this.db.prepare('DELETE FROM slots WHERE slot_key = ?').run(cleanKey);
      return Number(res.changes) > 0;
    });
  }

  syncSlots(slotKey = null) {
    return this.withRetry(() => this.runImmediate(() => {
      const rows = slotKey
        ? this.db.prepare('SELECT slot_key, watch_file FROM slots WHERE slot_key = ?').all(String(slotKey).trim().toLowerCase())
        : this.db.prepare('SELECT slot_key, watch_file FROM slots WHERE watch_file IS NOT NULL').all();

      const updated = [];
      for (const row of rows) {
        if (!row.watch_file) continue;
        const freshHash = hashFile(path.join(this.root, row.watch_file));
        this.db
          .prepare('UPDATE slots SET file_hash = ?, updated_at = ? WHERE slot_key = ?')
          .run(freshHash, Date.now(), row.slot_key);
        updated.push({ key: row.slot_key, watchFile: row.watch_file, synced: Boolean(freshHash) });
      }
      return updated;
    }));
  }

  getSlots() {
    return this.withRetry(() => {
      const rows = this.db.prepare('SELECT * FROM slots ORDER BY slot_key ASC').all();
      return rows.map((row) => {
        let drifted = false;
        let watchMissing = false;
        if (row.watch_file) {
          const currentHash = hashFile(path.join(this.root, row.watch_file));
          if (!currentHash) {
            watchMissing = true;
            drifted = Boolean(row.file_hash);
          } else {
            drifted = Boolean(row.file_hash && currentHash !== row.file_hash);
          }
        }
        return {
          key: row.slot_key,
          value: row.value,
          rejected: JSON.parse(row.rejected_json || '[]'),
          watchFile: row.watch_file,
          drifted,
          watchMissing
        };
      });
    });
  }

  archivePage(sessionId, role, rawContent) {
    const clean = scrubText(stripAnsi(rawContent)).trim();
    if (!clean) return null;

    const insertedId = this.withRetry(() => {
      const res = this.db
        .prepare('INSERT INTO pages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)')
        .run(String(sessionId), String(role), clean, Date.now());

      if (this.ftsEnabled) {
        try {
          this.db.prepare('INSERT INTO pages_fts(rowid, content) VALUES (?, ?)').run(res.lastInsertRowid, clean);
        } catch {
          this.ftsEnabled = false;
        }
      }
      return Number(res.lastInsertRowid);
    });

    this.insertCount++;
    if (this.insertCount % 250 === 0) {
      this.pruneArchive(this.config.maxArchiveRows);
    }
    return insertedId;
  }

  archivePagesBatch(entries) {
    const cleanEntries = [];
    for (const entry of entries || []) {
      if (!entry) continue;
      const clean = scrubText(stripAnsi(entry.content)).trim();
      if (!clean) continue;
      cleanEntries.push({ sessionId: String(entry.sessionId), role: String(entry.role), content: clean });
    }
    if (cleanEntries.length === 0) return 0;

    return this.withRetry(() => {
      const now = Date.now();
      const insertPage = this.db.prepare('INSERT INTO pages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)');
      const insertFts = this.ftsEnabled ? this.db.prepare('INSERT INTO pages_fts(rowid, content) VALUES (?, ?)') : null;
      let count = 0;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of cleanEntries) {
          const res = insertPage.run(entry.sessionId, entry.role, entry.content, now);
          if (insertFts) {
            try {
              insertFts.run(res.lastInsertRowid, entry.content);
            } catch {
              this.ftsEnabled = false;
            }
          }
          count++;
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
      const before = this.insertCount;
      this.insertCount += count;
      if (Math.floor(this.insertCount / 250) > Math.floor(before / 250)) {
        this.pruneArchive(this.config.maxArchiveRows);
      }
      return count;
    });
  }

  pruneArchive(maxRows = this.config.maxArchiveRows) {
    return this.withRetry(() => {
      const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM pages').get();
      const total = countRow ? Number(countRow.cnt) : 0;
      if (total <= maxRows) return 0;

      const excess = total - maxRows;
      const victims = this.db.prepare('SELECT id, content FROM pages ORDER BY id ASC LIMIT ?').all(excess);
      if (victims.length === 0) return 0;

      const deleteFts = this.ftsEnabled
        ? this.db.prepare("INSERT INTO pages_fts(pages_fts, rowid, content) VALUES('delete', ?, ?)")
        : null;
      const deletePage = this.db.prepare('DELETE FROM pages WHERE id = ?');

      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of victims) {
          if (deleteFts) {
            try {
              deleteFts.run(row.id, row.content);
            } catch {
              this.ftsEnabled = false;
            }
          }
          deletePage.run(row.id);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
      return victims.length;
    });
  }

  getPageById(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return null;
    return this.withRetry(() =>
      this.db.prepare('SELECT id, session_id, role, content, created_at FROM pages WHERE id = ?').get(numId) || null
    );
  }

  searchArchive(query, limit = 5) {
    const safeLimit = Math.max(1, Math.min(20, Number(limit) || 5));
    const trimmed = String(query || '').trim();
    if (!trimmed) return [];

    return this.withRetry(() => {
      let rows = [];
      if (this.ftsEnabled) {
        const andQuery = buildFtsQuery(trimmed, 'AND');
        if (andQuery) {
          try {
            rows = this.db.prepare(`
              SELECT p.id, p.session_id, p.role, p.content, p.created_at
              FROM pages_fts f
              JOIN pages p ON p.id = f.rowid
              WHERE pages_fts MATCH ?
              ORDER BY p.id DESC
              LIMIT ?
            `).all(andQuery, safeLimit);
          } catch {
            rows = [];
          }
        }

        if (rows.length === 0) {
          const orQuery = buildFtsQuery(trimmed, 'OR');
          if (orQuery && orQuery !== andQuery) {
            try {
              rows = this.db.prepare(`
                SELECT p.id, p.session_id, p.role, p.content, p.created_at
                FROM pages_fts f
                JOIN pages p ON p.id = f.rowid
                WHERE pages_fts MATCH ?
                ORDER BY p.id DESC
                LIMIT ?
              `).all(orQuery, safeLimit);
            } catch {
              rows = [];
            }
          }
        }
      }

      if (rows.length === 0) {
        rows = this.db.prepare(`
          SELECT id, session_id, role, content, created_at
          FROM pages
          WHERE content LIKE ?
          ORDER BY id DESC
          LIMIT ?
        `).all(`%${trimmed}%`, safeLimit);
      }

      return rows;
    });
  }

  recordError(rawLine, cooldownMs = this.config.errorCooldownMs, threshold = this.config.deadEndThreshold) {
    const normalized = scrubText(stripAnsi(rawLine))
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'UUID')
      .replace(/(?:\/tmp|\/var\/folders)\/[^\s"'`)]+/g, 'TMPPATH')
      .replace(/:\d+:\d+/g, ':L:C')
      .replace(/0x[0-9a-fA-F]+/g, '0xADDR')
      .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,}\b/gi, 'HEX')
      .replace(/\b\d{4,}\b/g, 'N')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 220);

    if (!normalized) {
      return { errorHash: '', signature: '', count: 0, banned: false, deduplicated: true };
    }

    const now = Date.now();
    const ttlMs = this.config.deadEndTtlHours * 60 * 60 * 1000;
    const errorHash = hashText(normalized);

    return this.withRetry(() => this.runImmediate(() => {
      const existing = this.db
        .prepare('SELECT count, banned, last_attempt_ts, expires_at FROM dead_ends WHERE error_hash = ?')
        .get(errorHash);

      if (existing && existing.expires_at > now && cooldownMs > 0 && now - existing.last_attempt_ts < cooldownMs) {
        return {
          errorHash,
          signature: normalized,
          count: existing.count,
          banned: Boolean(existing.banned),
          deduplicated: true
        };
      }

      const prevCount = existing && existing.expires_at > now ? existing.count : 0;
      const nextCount = prevCount + 1;
      const banned = nextCount >= threshold ? 1 : 0;

      this.db.prepare(`
        INSERT INTO dead_ends (error_hash, signature, count, banned, last_seen, last_attempt_ts, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(error_hash) DO UPDATE SET
          signature = excluded.signature,
          count = excluded.count,
          banned = excluded.banned,
          last_seen = excluded.last_seen,
          last_attempt_ts = excluded.last_attempt_ts,
          expires_at = excluded.expires_at
      `).run(errorHash, normalized, nextCount, banned, now, now, now + ttlMs);

      return {
        errorHash,
        signature: normalized,
        count: nextCount,
        banned: Boolean(banned),
        deduplicated: false
      };
    }));
  }

  bumpAttemptWindow() {
    this.withRetry(() => {
      this.db.prepare('UPDATE dead_ends SET last_attempt_ts = 0 WHERE banned = 0').run();
    });
  }

  getBannedDeadEnds(limit = 10) {
    const now = Date.now();
    return this.withRetry(() =>
      this.db
        .prepare('SELECT error_hash, signature, count FROM dead_ends WHERE banned = 1 AND expires_at > ? ORDER BY last_seen DESC LIMIT ?')
        .all(now, limit)
    );
  }

  clearDeadEnds() {
    return this.withRetry(() => {
      const res = this.db.prepare('DELETE FROM dead_ends').run();
      return Number(res.changes);
    });
  }

  setVerifyCheck(command, lockedFilesMap = {}) {
    const cleanCmd = String(command || '').trim();
    if (!cleanCmd) throw new Error('Verification command is required');
    return this.withRetry(() => {
      this.db.prepare(`
        INSERT INTO verify_config (id, command, locked_files_json, last_pass_ts, updated_at)
        VALUES (1, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          command = excluded.command,
          locked_files_json = excluded.locked_files_json,
          updated_at = excluded.updated_at
      `).run(cleanCmd, JSON.stringify(lockedFilesMap), Date.now());
      return { command: cleanCmd, lockedFiles: lockedFilesMap };
    });
  }

  getVerifyCheck() {
    return this.withRetry(() => {
      const row = this.db.prepare('SELECT command, locked_files_json, last_pass_ts, updated_at FROM verify_config WHERE id = 1').get();
      if (!row) return null;
      return {
        command: row.command,
        lockedFiles: JSON.parse(row.locked_files_json || '{}'),
        lastPassTs: row.last_pass_ts,
        updatedAt: row.updated_at
      };
    });
  }

  markVerifyPassed() {
    this.withRetry(() => {
      this.db.prepare('UPDATE verify_config SET last_pass_ts = ? WHERE id = 1').run(Date.now());
    });
  }

  recordSessionStart(sessionId, cliName) {
    this.withRetry(() => {
      this.db.prepare(`
        INSERT INTO sessions (session_id, cli_name, started_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO NOTHING
      `).run(String(sessionId), String(cliName), Date.now());
    });
  }

  recordSessionEnd(sessionId, rolloverReason = '', peakTokens = 0) {
    this.withRetry(() => {
      this.db.prepare(`
        UPDATE sessions
        SET ended_at = ?, rollover_reason = ?, peak_tokens = MAX(peak_tokens, ?)
        WHERE session_id = ?
      `).run(Date.now(), String(rolloverReason), Number(peakTokens) || 0, String(sessionId));
    });
  }

  getRecentSessions(limit = 10) {
    return this.withRetry(() =>
      this.db.prepare('SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?').all(limit)
    );
  }

  setMeta(key, value) {
    this.withRetry(() => {
      this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(String(key), String(value));
    });
  }

  getMeta(key, fallback = null) {
    return this.withRetry(() => {
      const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(String(key));
      return row ? row.v : fallback;
    });
  }

  addMetaCounter(key, delta) {
    return this.withRetry(() => this.runImmediate(() => {
      const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(String(key));
      const next = (row ? Number(row.v) || 0 : 0) + Number(delta || 0);
      this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(String(key), String(next));
      return next;
    }));
  }

  getMetaCounter(key) {
    const val = this.getMeta(key, '0');
    return Number(val) || 0;
  }

  resetMetaCounter(key) {
    this.setMeta(key, '0');
  }

  logHeartbeat(action, detail) {
    this.withRetry(() => {
      this.db
        .prepare('INSERT INTO heartbeats (action, detail, ts) VALUES (?, ?, ?)')
        .run(String(action), scrubText(stripAnsi(detail)).slice(0, 180), Date.now());
    });
  }

  getStats() {
    return this.withRetry(() => {
      const pages = this.db.prepare('SELECT COUNT(*) AS cnt FROM pages').get().cnt;
      const slots = this.db.prepare('SELECT COUNT(*) AS cnt FROM slots').get().cnt;
      const deadEnds = this.db.prepare('SELECT COUNT(*) AS cnt FROM dead_ends WHERE banned = 1 AND expires_at > ?').get(Date.now()).cnt;
      const sessions = this.db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get().cnt;
      const integrityRow = this.db.prepare('PRAGMA integrity_check').get();
      const dbBytes = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
      return {
        pages,
        slots,
        bannedDeadEnds: deadEnds,
        sessions,
        ftsEnabled: this.ftsEnabled,
        integrity: integrityRow ? integrityRow.integrity_check : 'unknown',
        dbBytes
      };
    });
  }

  vacuum() {
    this.withRetry(() => {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    });
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }
}
