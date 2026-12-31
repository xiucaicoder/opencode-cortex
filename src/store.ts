import { connect, type Database, type Transaction } from "@tursodatabase/database";
import type { EncryptionOpts } from "@tursodatabase/database-common";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { MemoryError } from "./errors.js";
import { migrateProjects } from "./migrate.js";
import { log } from "./logger.js";

export const CATEGORIES = [
  "domain_rule",
  "arch_decision",
  "data_constraint",
  "pitfall",
] as const;
export type MemoryCategory = (typeof CATEGORIES)[number];

export const SOURCES = ["auto", "manual", "import"] as const;
export type MemorySource = (typeof SOURCES)[number];

export type MemoryStatus = "active" | "archived";

export type MemoryKind = "knowledge" | "experience" | "script";

export interface MemoryRecord {
  project_id?: string;
  project_name?: string;
  kind?: MemoryKind;
  id: string;
  title: string;
  category: MemoryCategory;
  content: string;
  related_files: string[];
  source: MemorySource;
  source_ref: string | null;
  status: MemoryStatus;
  review_note: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface MemorySearchHit extends MemoryRecord {
  similarity: number;
}

export interface NearestMemory {
  id: string;
  available: boolean;
  version: number;
  title: string;
  content: string;
  source: MemorySource;
  similarity: number;
}

export interface StoreOptions {
  projectKey?: string;
  projectName?: string;
  dbPath: string;
  dimensions: number;
  model: string;
  dtype: string;
  pooling: string;
  encryption?: EncryptionOpts | null;
  readOnly?: boolean;
  /** Busy timeout per write attempt. Defaults to 2000 ms. */
  busyTimeoutMs?: number;
  /** Backoff before the single retry after a busy timeout. Defaults to 250 ms. */
  busyRetryDelayMs?: number;
}

export interface ExtractionCursor {
  messageId: string | null;
  offset: number;
}

export interface ExtractionJob {
  session_id: string;
  token: string;
  due: number;
  retries: number;
  model: string | null;
}

export interface SessionState {
  last_extracted_message_id: string | null;
  last_extracted_offset: number;
  last_extracted_at: number | null;
  watermark_at: number | null;
  attempt_target_id: string | null;
  failed_attempts: number;
  failed_at: number | null;
}

export type MemoryConflict = {
  memory_id: string;
  memory_version: number;
  current_title: string;
  current_content: string;
  title: string;
  category: string;
  content: string;
  source_ref: string;
  created_at: number;
  blocks_recall: number;
} & Record<string, unknown>;

export interface ConflictSummary {
  id: string;
  version: number;
  title: string;
  candidateCount: number;
  blocksRecall: boolean;
}

export interface MemoryHistoryEntry {
  memory_id: string;
  version: number;
  title: string;
  category: MemoryCategory;
  content: string;
  related_files: string[];
  source: MemorySource;
  source_ref: string | null;
  status: MemoryStatus;
  updated_at: number;
}

export interface RecallStats {
  recallCount: number;
  lastRecalledAt: number | null;
}

export interface SearchOptions {
  includeConflicts?: boolean;
  minScore?: number;
  relatedFile?: string;
  tentativeScorePenalty?: number;
}

const SCHEMA_VERSION = "1";
const AVAILABLE_MEMORY = `status = 'active' AND NOT EXISTS (
  SELECT 1 FROM memory_conflicts
  WHERE memory_id = memories.id AND memory_version = memories.version AND blocks_recall = 1
)`;

function parseRelatedFiles(value: unknown): string[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readKind(row: Record<string, unknown>): MemoryKind {
  if (row.kind === "script" || row.kind === "experience" || row.kind === "knowledge") return row.kind;
  return row.category === "pitfall" ? "experience" : "knowledge";
}

function rowToRecord(row: Record<string, unknown>): MemoryRecord {
  return {
    kind: readKind(row),
    project_id: String(row.project_id ?? ""), project_name: String(row.project_name ?? ""),
    id: String(row.id),
    title: String(row.title),
    category: String(row.category) as MemoryCategory,
    content: String(row.content),
    related_files: parseRelatedFiles(row.related_files),
    source: String(row.source) as MemorySource,
    source_ref: row.source_ref == null ? null : String(row.source_ref),
    status: String(row.status) as MemoryStatus,
    review_note: row.review_note == null ? null : String(row.review_note),
    version: Number(row.version),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function escapeLike(token: string): string {
  return token.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function isBusyError(error: unknown): boolean {
  return /locked|busy/i.test(error instanceof Error ? error.message : String(error));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every table copied by the encrypted snapshot path, in dependency-free order. */
const BACKUP_TABLES = [
  "project_meta",
  "memories",
  "session_state",
  "memory_history",
  "memory_conflicts",
  "memory_evidence_times",
  "memory_stats",
  "extraction_queue",
  "activity",
] as const;

function splitCodeIdentifier(raw: string): string[] {
  const parts: string[] = [];
  const lower = raw.toLowerCase();
  if (lower.length >= 2) parts.push(lower);
  const split = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_\-./\\]+/);
  for (const part of split) {
    const token = part.toLowerCase().trim();
    if (token.length >= 2 && token !== lower) parts.push(token);
  }
  return parts;
}

function tokenize(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const tokens: string[] = [];
  const codeIdentifiers = trimmed.match(/[A-Za-z][A-Za-z0-9_.-]{1,}/g) ?? [];
  for (const identifier of codeIdentifiers) {
    tokens.push(...splitCodeIdentifier(identifier));
  }
  const normalized = trimmed.toLowerCase();
  try {
    const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
    // Intl can split an unfamiliar name into single Han characters.
    // Keep adjacent pairs without joining across punctuation or spaces.
    let previous = "";
    for (const part of segmenter.segment(normalized)) {
      const single = /^\p{Script=Han}$/u.test(part.segment);
      if (single && previous) tokens.push(previous + part.segment);
      previous = single ? part.segment : "";
      if (!part.isWordLike) continue;
      const word = part.segment.trim();
      if (word.length >= 2) tokens.push(word);
    }
  } catch {
    // Older runtimes without Intl.Segmenter: Latin words + CJK bigrams.
    for (const chunk of normalized.split(/[\s,，。；;:：、/\\|()（）\[\]{}<>《》"'`]+/)) {
      if (!chunk) continue;
      if (/[\u3400-\u9fff]/.test(chunk)) {
        if (chunk.length === 1) tokens.push(chunk);
        else for (let i = 0; i < chunk.length - 1; i++) tokens.push(chunk.slice(i, i + 2));
      } else if (chunk.length >= 2) {
        tokens.push(chunk);
      }
    }
  }
  return [...new Set(tokens)].slice(0, 24);
}

function normalizeFilePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

export function filePathMatches(relatedFiles: string[], targetFile: string): boolean {
  const target = normalizeFilePath(targetFile);
  if (!target || relatedFiles.length === 0) return false;
  const targetHasDir = target.includes("/");
  const targetBase = target.split("/").pop() ?? target;
  const targetStem = targetBase.replace(/\.[^.]+$/, "");
  for (const entry of relatedFiles) {
    const candidate = normalizeFilePath(entry);
    if (!candidate) continue;
    if (candidate === target || target.endsWith(`/${candidate}`) || candidate.endsWith(`/${target}`)) {
      return true;
    }
    const candidateHasDir = candidate.includes("/");
    if (!targetHasDir || !candidateHasDir) {
      const candidateBase = candidate.split("/").pop() ?? candidate;
      const candidateStem = candidateBase.replace(/\.[^.]+$/, "");
      if (candidateBase === targetBase || (candidateStem.length >= 3 && candidateStem === targetStem)) {
        return true;
      }
    }
  }
  return false;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

export function tokenizeQuery(text: string): string[] {
  return tokenize(text);
}

/**
 * One SQLite/Turso database per storage directory. Schema v1 is created from scratch;
 * pre-existing databases with unknown schema are refused, never migrated.
 */
export class MemoryStore {
  private db: Database | null = null;
  private opening: Promise<Database> | null = null;
  private transaction: Transaction | null = null;
  private readOnlySchema?: {
    hasKind: boolean;
    hasProject: boolean;
    hasMeta: boolean;
    hasConflicts: boolean;
    hasRecallFlag: boolean;
    hasHistory: boolean;
    hasStats: boolean;
    hasSessionState: boolean;
    hasWatermark: boolean;
  };

  constructor(private readonly options: StoreOptions) {}

  private get scope() { return this.options.projectKey ?? ""; }
  private get prefix() { return this.scope ? this.scope + ":" : ""; }
  isLocal(record: { project_id?: string }) { return (record.project_id ?? "") === this.scope; }
  migrationFailures = 0;

  async open(): Promise<void> {
    await this.connection();
  }

  async close(): Promise<void> {
    const db = this.db;
    this.db = null;
    this.opening = null;
    await db?.close();
  }

  async inTransaction<T>(fn: (store: MemoryStore) => Promise<T>): Promise<T> {
    if (this.transaction) return fn(this);
    const db = await this.connection();
    const attempt = (): Promise<T> =>
      db.transactionAsync(async (transaction) => {
        const store = new MemoryStore(this.options);
        store.transaction = transaction;
        return fn(store);
      }).immediate();
    try {
      return await attempt();
    } catch (error) {
      if (!isBusyError(error)) throw error;
      await delay(this.options.busyRetryDelayMs ?? 250);
      try {
        return await attempt();
      } catch (retryError) {
        if (isBusyError(retryError)) {
          throw new MemoryError("database_busy", "数据库正被占用，请稍后重试");
        }
        throw retryError;
      }
    }
  }

  /**
   * Write a consistent, lossless snapshot of this database to `path`. The
   * target must not exist. Unencrypted databases use VACUUM INTO, which
   * produces a byte-exact single-file copy including WAL content. Encrypted
   * databases are copied table by table into a fresh database created with
   * the same key, because VACUUM INTO would strip the encryption.
   */
  async snapshotTo(path: string): Promise<void> {
    const db = await this.query();
    if (!this.options.encryption) {
      await db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
      return;
    }
    const target = new MemoryStore({ ...this.options, dbPath: path, projectKey: undefined });
    try {
      const targetDb = await target.connection();
      await db.exec("BEGIN");
      try {
        for (const table of BACKUP_TABLES) {
          const rows = (await db.all(`SELECT * FROM ${table}`)) as Array<Record<string, unknown>>;
          await targetDb.exec(`DELETE FROM ${table}`);
          for (const row of rows) {
            const columns = Object.keys(row);
            if (columns.length === 0) continue;
            await targetDb.run(
              `INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(", ")})` +
                ` VALUES (${columns.map(() => "?").join(", ")})`,
              ...columns.map((column) => row[column])
            );
          }
        }
      } finally {
        await db.exec("ROLLBACK");
      }
      // Fold the WAL into the main file so a bare rename leaves a complete
      // database behind.
      await targetDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      await target.close();
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
  }

  private async query(): Promise<Database | Transaction> {
    return this.transaction ?? this.connection();
  }

  private async connection(): Promise<Database> {
    if (this.db) return this.db;
    if (this.opening) return this.opening;

    this.opening = (async () => {
      if (!this.options.readOnly) mkdirSync(dirname(this.options.dbPath), { recursive: true });
      const experimental: Array<"encryption" | "multiprocess_wal"> = ["encryption"];
      if (process.platform !== "win32") experimental.push("multiprocess_wal");
      const db = await connect(this.options.dbPath, {
        experimental,
        ...(this.options.readOnly ? { readonly: true, fileMustExist: true } : {}),
        ...(this.options.encryption ? { encryption: this.options.encryption } : {}),
        timeout: this.options.busyTimeoutMs ?? 2_000,
      });
      try {
        if (this.options.readOnly) {
          const tables = new Set((await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map(row => row.name));
          if (!tables.has("memories")) throw new Error("项目数据库没有记忆表");
          const hasConflicts = tables.has("memory_conflicts");
          const hasRecallFlag = hasConflicts && (await db.all("PRAGMA table_info(memory_conflicts)"))
            .some(row => row.name === "blocks_recall");
          const fields = new Set((await db.all("PRAGMA table_info(memories)")).map(row => row.name));
          const hasSessionState = tables.has("session_state");
          const hasWatermark = hasSessionState &&
            (await db.all("PRAGMA table_info(session_state)")).some(row => row.name === "watermark_at");
          this.readOnlySchema = {
            hasKind: fields.has("kind"), hasProject: fields.has("project_id"),
            hasMeta: tables.has("project_meta"),
            hasConflicts,
            hasRecallFlag,
            hasHistory: tables.has("memory_history"),
            hasStats: tables.has("memory_stats"),
            hasSessionState,
            hasWatermark,
          };
        } else {
          await this.initialize(db);
          if (this.scope) this.migrationFailures = await migrateProjects(db, this.options);
        }
      } catch (error) {
        await db.close();
        throw error;
      }
      this.db = db;
      return db;
    })();

    try {
      return await this.opening;
    } finally {
      this.opening = null;
    }
  }

  private async initialize(db: Database): Promise<void> {
    const existing = (await db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'"
    )) as { name?: string } | null;
    const hasMeta = (await db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'"
    )) as { name?: string } | null;
    const version = hasMeta ? await this.getMetaWith(db, "schema_version") : null;

    if (!existing && !hasMeta) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS project_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '', project_name TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'knowledge',
          category TEXT NOT NULL CHECK (category IN ('domain_rule','arch_decision','data_constraint','pitfall')),
          content TEXT NOT NULL,
          related_files TEXT NOT NULL DEFAULT '[]',
          source TEXT NOT NULL CHECK (source IN ('auto','manual','import')),
          source_ref TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
          review_note TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          vector F32_BLOB(${this.options.dimensions}) NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memories_status_updated ON memories(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
        CREATE TABLE IF NOT EXISTS session_state (
          session_id TEXT PRIMARY KEY,
          last_extracted_message_id TEXT,
          last_extracted_offset INTEGER NOT NULL DEFAULT 0,
          last_extracted_at INTEGER,
          watermark_at INTEGER,
          attempt_target_id TEXT,
          failed_attempts INTEGER NOT NULL DEFAULT 0,
          failed_at INTEGER
        );
      `);
      await db.batch(
        [
          {
            sql: "INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)",
            args: ["schema_version", SCHEMA_VERSION],
          },
          {
            sql: "INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)",
            args: ["embedding_model", this.options.model],
          },
          {
            sql: "INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)",
            args: ["embedding_dimensions", String(this.options.dimensions)],
          },
          {
            sql: "INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)",
            args: ["embedding_dtype", this.options.dtype],
          },
          {
            sql: "INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)",
            args: ["embedding_pooling", this.options.pooling],
          },
        ],
        "immediate"
      );
      await this.ensureMemoryHistory(db);
      return;
    }

    if (!hasMeta || !existing) {
      throw new Error(
        `项目数据库 ${this.options.dbPath} 结构不完整（memories/project_meta 缺失）。新项目只支持全新 schema v1，请移走旧数据库。`
      );
    }
    if (version === null) {
      throw new Error(
        `项目数据库 ${this.options.dbPath} 缺少 schema_version。新项目只支持全新 schema v1，请移走旧数据库。`
      );
    }
    if (version !== SCHEMA_VERSION) {
      throw new Error(
        `项目数据库 schema 版本为 ${version}，当前插件只支持 v${SCHEMA_VERSION}。请使用旧版本导出后再重建。`
      );
    }

    const model = await this.getMetaWith(db, "embedding_model");
    const dimensions = await this.getMetaWith(db, "embedding_dimensions");
    const dtype = await this.getMetaWith(db, "embedding_dtype");
    const pooling = await this.getMetaWith(db, "embedding_pooling");
    if (model !== this.options.model) {
      throw new Error(
        `Embedding 模型不匹配：库由 ${model ?? "未知模型"} 建立，当前配置为 ${this.options.model}。请改回原模型或重建库。`
      );
    }
    if (dimensions !== String(this.options.dimensions)) {
      throw new Error(
        `Embedding 维度不匹配：库为 ${dimensions ?? "未知"} 维，当前配置为 ${this.options.dimensions} 维。请改回原维度或重建库。`
      );
    }
    if (dtype !== this.options.dtype) {
      throw new Error(
        `Embedding dtype 不匹配：库为 ${dtype ?? "未知"}，当前配置为 ${this.options.dtype}。请改回原 dtype 或重建库。`
      );
    }
    if (pooling !== this.options.pooling) {
      throw new Error(
        `Embedding pooling 不匹配：库为 ${pooling ?? "未知"}，当前为 ${this.options.pooling}。请恢复原 pooling 或重建库。`
      );
    }
    const shortened = await this.shortenLegacyUuidIds(db);
    if (shortened > 0) log("memory ids shortened", { count: shortened });
    await db.exec(`
      CREATE TABLE IF NOT EXISTS session_state (
        session_id TEXT PRIMARY KEY,
        last_extracted_message_id TEXT,
        last_extracted_offset INTEGER NOT NULL DEFAULT 0,
        last_extracted_at INTEGER,
        watermark_at INTEGER,
        attempt_target_id TEXT,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        failed_at INTEGER
      )
    `);
    await this.ensureSessionStateColumns(db);
    await this.ensureMemoryHistory(db);
  }

  /** Keep the previous state atomically for updates and archives. */
  private async ensureMemoryHistory(db: Database): Promise<void> {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS extraction_queue (
        session_id TEXT PRIMARY KEY, token TEXT NOT NULL, due INTEGER NOT NULL,
        retries INTEGER NOT NULL, model TEXT
      );
      CREATE TABLE IF NOT EXISTS activity (
        at INTEGER NOT NULL, kind TEXT NOT NULL, added INTEGER NOT NULL, updated INTEGER NOT NULL,
        skipped INTEGER NOT NULL, duplicates INTEGER NOT NULL, ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS activity_time ON activity(at);
      CREATE TABLE IF NOT EXISTS memory_history (
        memory_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        related_files TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (memory_id, version)
      );
      CREATE TABLE IF NOT EXISTS memory_conflicts (
        memory_id TEXT NOT NULL,
        memory_version INTEGER NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        blocks_recall INTEGER NOT NULL,
        PRIMARY KEY (memory_id, memory_version, content, source_ref)
      );
      CREATE TABLE IF NOT EXISTS memory_evidence_times (
        memory_id TEXT PRIMARY KEY,
        evidence_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_stats (
        memory_id TEXT PRIMARY KEY,
        recall_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at INTEGER
      );
      CREATE TRIGGER IF NOT EXISTS memories_history_before_update
      BEFORE UPDATE ON memories
      WHEN NEW.version > OLD.version
      BEGIN
        INSERT INTO memory_history
          (memory_id, version, title, category, content, related_files, source, source_ref, status, updated_at)
        VALUES
          (OLD.id, OLD.version, OLD.title, OLD.category, OLD.content, OLD.related_files, OLD.source, OLD.source_ref, OLD.status, OLD.updated_at);
      END;
    `);
    await db.transactionAsync(async (tx) => {
      const memories = await tx.all("PRAGMA table_info(memories)") as Array<{ name: string }>;
      if (!memories.some(c => c.name === "project_id")) {
        await tx.exec("ALTER TABLE memories ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");
        await tx.exec("ALTER TABLE memories ADD COLUMN project_name TEXT NOT NULL DEFAULT ''");
      }
      if (!memories.some(c => c.name === "kind")) {
        // Only a stored snapshot qualifies as a script. Keep versions and vectors intact.
        await tx.exec("ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'knowledge'");
        await tx.exec(`UPDATE memories SET kind = 'experience'
          WHERE category = 'pitfall' OR title LIKE '【经验】%'`);
        await tx.exec(`UPDATE memories SET kind = 'script'
          WHERE id IN (SELECT substr(key, 8) FROM project_meta WHERE key LIKE 'script.%')`);
      }
      const columns = await tx.all("PRAGMA table_info(memory_conflicts)") as Array<{ name: string }>;
      if (!columns.some(({ name }) => name === "blocks_recall")) {
        // Earlier candidates had no confirmed-contradiction flag.
        await tx.exec("ALTER TABLE memory_conflicts ADD COLUMN blocks_recall INTEGER NOT NULL DEFAULT 0");
      }
    }).immediate();
  }

  /** Stage 2 generated UUIDs; shorten them once while keeping ids unique. */
  private async shortenLegacyUuidIds(db: Database): Promise<number> {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rows = (await db.all("SELECT id FROM memories")) as Array<{ id?: string }>;
    const used = new Set(rows.map((row) => String(row.id)));
    const legacy = [...used].filter((id) => uuid.test(id));
    let changed = 0;
    for (const oldId of legacy) {
      let candidate: string | null = null;
      for (const bytes of [4, 5, 6]) {
        for (let attempt = 0; attempt < 20; attempt++) {
          const value = randomBytes(bytes).toString("hex");
          if (!used.has(value)) {
            candidate = value;
            break;
          }
        }
        if (candidate) break;
      }
      if (!candidate) throw new Error(`无法为旧记忆 ${oldId} 生成唯一短 id`);
      await db.run("UPDATE memories SET id = ? WHERE id = ?", candidate, oldId);
      used.delete(oldId);
      used.add(candidate);
      changed++;
    }
    return changed;
  }

  /** Add extraction progress fields to existing schema v1 databases. */
  private async ensureSessionStateColumns(db: Database): Promise<void> {
    const columns: Array<[string, string]> = [
      ["last_extracted_offset", "INTEGER NOT NULL DEFAULT 0"],
      ["watermark_at", "INTEGER"],
      ["attempt_target_id", "TEXT"],
      ["failed_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["failed_at", "INTEGER"],
    ];
    await db.transactionAsync(async (transaction) => {
      const rows = (await transaction.all("PRAGMA table_info(session_state)")) as Array<{
        name?: string;
      }>;
      const existing = new Set(rows.map((row) => String(row.name)));
      for (const [name, definition] of columns) {
        if (!existing.has(name)) {
          await transaction.exec(`ALTER TABLE session_state ADD COLUMN ${name} ${definition}`);
        }
      }
    }).immediate();
  }

  private async getMetaWith(db: Database | Transaction, key: string): Promise<string | null> {
    const row = (await db.get("SELECT value FROM project_meta WHERE key = ?", key)) as
      | { value?: string }
      | null;
    return row?.value ?? null;
  }

  // Overview and Dreaming depend on the current project's source sessions.
  private metaKey(key: string) {
    return key === "overview" || key.startsWith("dream.") ? this.prefix + key : key;
  }

  async getMeta(key: string): Promise<string | null> {
    const db = await this.query();
    if (this.readOnlySchema?.hasMeta === false) return null;
    return this.getMetaWith(db, this.metaKey(key));
  }

  async existingMetaKeys(keys: string[]): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const db = await this.query();
    if (this.readOnlySchema?.hasMeta === false) return new Set();
    const rows = await db.all(
      `SELECT key FROM project_meta WHERE key IN (${keys.map(() => "?").join(",")})`, ...keys
    );
    return new Set(rows.map(row => String(row.key)));
  }

  async hasScriptSnapshot(snapshot: string): Promise<boolean> {
    const db = await this.query();
    return !!await db.get(
      "SELECT 1 FROM project_meta AS p JOIN memories AS m ON p.key = 'script.' || m.id " +
      "WHERE m.status = 'active' AND m.kind = 'script' AND p.value = ? LIMIT 1", snapshot
    );
  }

  async setMeta(key: string, value: string): Promise<void> {
    const db = await this.query();
    await db.run(
      "INSERT INTO project_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      this.metaKey(key),
      value
    );
  }

  async recordProject(info: { identity: string; root: string; name: string }): Promise<void> {
    if (this.scope) return this.setMeta("project." + this.scope, JSON.stringify(info));
    await this.setMeta("project_identity", info.identity);
    await this.setMeta("project_path", info.root);
    await this.setMeta("project_name", info.name);
  }

  async pendingJobs(): Promise<ExtractionJob[]> {
    const jobs = await (await this.query()).all("SELECT * FROM extraction_queue WHERE session_id LIKE ? ORDER BY due", this.prefix + "%") as ExtractionJob[];
    return jobs.map(job => ({ ...job, session_id: job.session_id.slice(this.prefix.length) }));
  }

  async enqueue(job: ExtractionJob): Promise<void> {
    await (await this.query()).run(
      "INSERT OR REPLACE INTO extraction_queue(session_id, token, due, retries, model) VALUES (?, ?, ?, ?, ?)",
      this.prefix + job.session_id, job.token, job.due, job.retries, job.model
    );
  }

  async reschedule(job: ExtractionJob): Promise<boolean> {
    const result = await (await this.query()).run(
      "UPDATE extraction_queue SET due=?, retries=? WHERE session_id=? AND token=?",
      job.due, job.retries, this.prefix + job.session_id, job.token
    );
    return Number(result.changes) > 0;
  }

  async removeJob(id: string, token?: string): Promise<void> {
    const db = await this.query();
    if (token) await db.run("DELETE FROM extraction_queue WHERE session_id=? AND token=?", this.prefix + id, token);
    else await db.run("DELETE FROM extraction_queue WHERE session_id=?", this.prefix + id);
  }

  async recordActivity(kind: "learn" | "ok" | "failed" | "hit" | "miss" | "recall_error" | "dry",
    values: { added?: number; updated?: number; skippedItems?: number; duplicates?: number; ms?: number } = {},
    at = Date.now()): Promise<void> {
    const db = await this.query();
    await db.run("INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?, ?)", at, kind, values.added ?? 0,
      values.updated ?? 0, values.skippedItems ?? 0, values.duplicates ?? 0, values.ms ?? 0);
    await db.run("DELETE FROM activity WHERE at < ?", at - 7 * 86400000);
  }

  async activityStats(now = Date.now(), since = now - 7 * 86400000) {
    const db = await this.query();
    const available = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='activity'");
    if (!available) return null;
    const rows = await db.all("SELECT * FROM activity WHERE at >= ? ORDER BY ms", since) as
      Array<{kind: string; at: number; added: number; updated: number; skipped: number; duplicates: number; ms: number}>;
    const count = (kind: string) => rows.filter(r => r.kind === kind).length;
    const ok = rows.filter(r => r.kind === "ok");
    const sum = (key: "added" | "updated" | "skipped" | "duplicates") => ok.reduce((n,r) => n + r[key], 0);
    const recalls = rows.filter(r => r.kind === "hit" || r.kind === "miss");
    const current = await db.get(`
      SELECT (SELECT COUNT(*) FROM extraction_queue) AS pending,
        (SELECT COUNT(*) FROM memories WHERE status='active' AND review_note='tentative') AS tentative
    `) as {pending: number; tentative: number};
    return {
      ...current, successful: ok.length, failed: count("failed"), dry: count("dry"),
      learned: count("learn"), added: sum("added") + count("learn"), updated: sum("updated"), skipped: sum("skipped"), duplicates: sum("duplicates"),
      last: ok.reduce((t,r) => Math.max(t, r.at), 0),
      hits: count("hit"), misses: count("miss"), recallErrors: count("recall_error"),
      mean: recalls.length ? Math.round(recalls.reduce((n,r) => n + r.ms, 0) / recalls.length) : null,
      p95: recalls[Math.ceil(recalls.length * 0.95) - 1]?.ms ?? null,
    };
  }

  async getSessionState(sessionID: string): Promise<SessionState> {
    const db = await this.query();
    const watermarkColumn = this.readOnlySchema?.hasWatermark === false ? "NULL" : "watermark_at";
    const row = (await db.get(
      `SELECT last_extracted_message_id, last_extracted_offset, last_extracted_at,
              ${watermarkColumn} AS watermark_at, attempt_target_id, failed_attempts, failed_at
       FROM session_state WHERE session_id = ?`,
      this.prefix + sessionID
    )) as Partial<SessionState> | null;
    return {
      last_extracted_message_id: row?.last_extracted_message_id ?? null,
      last_extracted_offset: row?.last_extracted_offset ?? 0,
      last_extracted_at: row?.last_extracted_at ?? null,
      watermark_at: row?.watermark_at == null ? null : Number(row.watermark_at),
      attempt_target_id: row?.attempt_target_id ?? null,
      failed_attempts: row?.failed_attempts ?? 0,
      failed_at: row?.failed_at ?? null,
    };
  }

  /** Advance the watermark and clear all retry bookkeeping. */
  async setSessionState(
    sessionID: string,
    cursor: ExtractionCursor,
    at: number | null,
    watermarkAt: number | null = null
  ): Promise<void> {
    const db = await this.query();
    await db.run(
      `INSERT INTO session_state (
         session_id, last_extracted_message_id, last_extracted_offset, last_extracted_at, watermark_at,
         attempt_target_id, failed_attempts, failed_at
       ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL)
       ON CONFLICT(session_id) DO UPDATE SET
         last_extracted_message_id = excluded.last_extracted_message_id,
         last_extracted_offset = excluded.last_extracted_offset,
         last_extracted_at = excluded.last_extracted_at,
         watermark_at = excluded.watermark_at,
         attempt_target_id = NULL,
         failed_attempts = 0,
         failed_at = NULL`,
      this.prefix + sessionID,
      cursor.messageId,
      cursor.offset,
      at,
      watermarkAt
    );
  }

  /**
   * Record a batch failure without moving the watermark. Attempts reset
   * when the target message changes.
   */
  async recordExtractionFailure(
    sessionID: string,
    targetMessageID: string,
    at: number
  ): Promise<number> {
    const state = await this.getSessionState(sessionID);
    const attempts =
      state.attempt_target_id === targetMessageID ? state.failed_attempts + 1 : 1;
    const db = await this.query();
    await db.run(
      `INSERT INTO session_state (
         session_id, attempt_target_id, failed_attempts, failed_at
       ) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         attempt_target_id = excluded.attempt_target_id,
         failed_attempts = excluded.failed_attempts,
         failed_at = excluded.failed_at`,
      this.prefix + sessionID,
      targetMessageID,
      attempts,
      at
    );
    return attempts;
  }

  async getOverview(): Promise<string> {
    return (await this.getMeta("overview")) ?? "";
  }

  async setOverview(content: string): Promise<void> {
    await this.setMeta("overview", content);
  }

  async insert(record: MemoryRecord, vector: Float32Array): Promise<void> {
    const db = await this.query();
    await db.run(
      `INSERT INTO memories (
        id, title, category, content, related_files, source, source_ref,
        status, review_note, version, created_at, updated_at, kind, project_id, project_name, vector
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?, ?, ?, ?, vector32(?))`,
      record.id,
      record.title,
      record.category,
      record.content,
      JSON.stringify(record.related_files),
      record.source,
      record.source_ref,
      record.review_note,
      record.created_at,
      record.updated_at,
      record.kind ?? (record.category === "pitfall" ? "experience" : "knowledge"),
      this.scope, this.options.projectName ?? "",
      JSON.stringify(Array.from(vector))
    );
  }

  async update(
    record: MemoryRecord,
    expectedVersion: number,
    vector: Float32Array
  ): Promise<number> {
    const db = await this.query();
    const result = await db.run(
      `UPDATE memories
       SET title = ?, category = ?, content = ?, related_files = ?, source_ref = ?, source = ?,
           review_note = ?, version = version + 1, updated_at = ?, vector = vector32(?)
       WHERE id = ? AND status = 'active' AND version = ?`,
      record.title,
      record.category,
      record.content,
      JSON.stringify(record.related_files),
      record.source_ref,
      record.source,
      record.review_note,
      record.updated_at,
      JSON.stringify(Array.from(vector)),
      record.id,
      expectedVersion
    );
    return Number(result.changes);
  }

  async unarchive(id: string, version: number): Promise<boolean> {
    const result = await (await this.query()).run(
      `UPDATE memories SET status = 'active', version = version + 1, updated_at = ?
       WHERE id = ? AND status = 'archived' AND version = ?`, Date.now(), id, version);
    return Number(result.changes) === 1;
  }

  async archive(id: string, expectedVersion: number, updatedAt: number): Promise<number> {
    const db = await this.query();
    const result = await db.run(
      `UPDATE memories
       SET status = 'archived', version = version + 1, updated_at = ?
       WHERE id = ? AND status = 'active' AND version = ?`,
      updatedAt,
      id,
      expectedVersion
    );
    return Number(result.changes);
  }

  /**
   * Archive active tentative memories that have not been recalled (or created, if
   * never recalled) since `cutoffTimestamp`. The BEFORE UPDATE trigger records
   * the prior version in memory_history automatically.
   */
  async archiveStaleTentative(cutoffTimestamp: number, now: number): Promise<number> {
    const db = await this.query();
    const result = await db.run(
      `UPDATE memories
       SET status = 'archived', version = version + 1, updated_at = ?
       WHERE status = 'active'
         AND project_id = ? AND review_note = 'tentative'
         AND COALESCE(
           (SELECT last_recalled_at FROM memory_stats WHERE memory_id = memories.id),
           created_at
         ) < ?`,
      now, this.scope,
      cutoffTimestamp
    );
    return Number(result.changes);
  }

  async getById(id: string): Promise<MemoryRecord | null> {
    const db = await this.query();
    const row = await db.get("SELECT * FROM memories WHERE id = ?", id);
    return row ? rowToRecord(row as Record<string, unknown>) : null;
  }

  async recordConflict(id: string, version: number, candidate: {
    title: string; category: string; content: string; source_ref: string; blocksRecall: boolean;
  }): Promise<void> {
    const db = await this.query();
    await db.run(
      `INSERT INTO memory_conflicts
        (memory_id, memory_version, category, title, content, source_ref, created_at, blocks_recall)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(memory_id, memory_version, content, source_ref) DO UPDATE
        SET blocks_recall = max(memory_conflicts.blocks_recall, excluded.blocks_recall)`,
      id, version, candidate.category, candidate.title, candidate.content, candidate.source_ref, Date.now(),
      Number(candidate.blocksRecall)
    );
  }

  async listConflicts(): Promise<MemoryConflict[]> {
    const db = await this.query();
    if (this.readOnlySchema?.hasConflicts === false) return [];
    return db.all(`SELECT c.*, m.title AS current_title, m.content AS current_content
      FROM memory_conflicts c JOIN memories m ON m.id = c.memory_id AND m.version = c.memory_version
      WHERE m.status = 'active' ORDER BY c.created_at DESC`) as Promise<MemoryConflict[]>;
  }

  async listConflictSummaries(localOnly = false): Promise<ConflictSummary[]> {
    const db = await this.query();
    if (this.readOnlySchema?.hasConflicts === false) return [];
    const recallExpr = this.readOnlySchema?.hasRecallFlag === false ? "0" : "MAX(c.blocks_recall)";
    const rows = (await db.all(
      `SELECT m.id, m.version, m.title, COUNT(*) AS candidate_count, ${recallExpr} AS blocks_recall
       FROM memory_conflicts c
       JOIN memories m ON m.id = c.memory_id AND m.version = c.memory_version
       WHERE m.status = 'active' ${localOnly ? "AND m.project_id=?" : ""}
       GROUP BY m.id, m.version, m.title
       ORDER BY MAX(c.created_at) DESC`, ...(localOnly ? [this.scope] : [])
    )) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      version: Number(row.version),
      title: String(row.title),
      candidateCount: Number(row.candidate_count),
      blocksRecall: Number(row.blocks_recall) === 1,
    }));
  }

  async clearConflicts(id: string, version: number): Promise<number> {
    const db = await this.query();
    const result = await db.run(
      "DELETE FROM memory_conflicts WHERE memory_id = ? AND memory_version = ?",
      id,
      version
    );
    return Number(result.changes);
  }

  async listHistory(id: string): Promise<MemoryHistoryEntry[]> {
    const db = await this.query();
    if (this.readOnlySchema?.hasHistory === false) return [];
    const rows = (await db.all(
      "SELECT * FROM memory_history WHERE memory_id = ? ORDER BY version DESC",
      id
    )) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      memory_id: String(row.memory_id),
      version: Number(row.version),
      title: String(row.title),
      category: String(row.category) as MemoryCategory,
      content: String(row.content),
      related_files: parseRelatedFiles(row.related_files),
      source: String(row.source) as MemorySource,
      source_ref: row.source_ref == null ? null : String(row.source_ref),
      status: String(row.status) as MemoryStatus,
      updated_at: Number(row.updated_at),
    }));
  }

  async recordRecalls(ids: string[], at = Date.now()): Promise<void> {
    if (ids.length === 0 || this.options.readOnly) return;
    const db = await this.query();
    for (const id of ids) {
      await db.run(
        `INSERT INTO memory_stats (memory_id, recall_count, last_recalled_at) VALUES (?, 1, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           recall_count = memory_stats.recall_count + 1,
           last_recalled_at = excluded.last_recalled_at`,
        id,
        at
      );
    }
  }

  async getRecallStats(): Promise<Map<string, RecallStats>> {
    const result = new Map<string, RecallStats>();
    const db = await this.query();
    if (this.readOnlySchema?.hasStats === false) return result;
    const rows = (await db.all(
      "SELECT memory_id, recall_count, last_recalled_at FROM memory_stats"
    )) as Array<Record<string, unknown>>;
    for (const row of rows) {
      result.set(String(row.memory_id), {
        recallCount: Number(row.recall_count ?? 0),
        lastRecalledAt: row.last_recalled_at == null ? null : Number(row.last_recalled_at),
      });
    }
    return result;
  }

  async listSessionStates(): Promise<Array<SessionState & { session_id: string }>> {
    const db = await this.query();
    if (this.readOnlySchema?.hasSessionState === false) return [];
    const watermarkColumn = this.readOnlySchema?.hasWatermark === false ? "NULL" : "watermark_at";
    const rows = (await db.all(
      `SELECT session_id, last_extracted_message_id, last_extracted_offset, last_extracted_at,
              ${watermarkColumn} AS watermark_at, attempt_target_id, failed_attempts, failed_at
       FROM session_state WHERE session_id LIKE ?
       ORDER BY COALESCE(failed_at, last_extracted_at, 0) DESC`, this.prefix + "%"
    )) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      session_id: String(row.session_id).slice(this.prefix.length),
      last_extracted_message_id: row.last_extracted_message_id == null ? null : String(row.last_extracted_message_id),
      last_extracted_offset: Number(row.last_extracted_offset ?? 0),
      last_extracted_at: row.last_extracted_at == null ? null : Number(row.last_extracted_at),
      watermark_at: row.watermark_at == null ? null : Number(row.watermark_at),
      attempt_target_id: row.attempt_target_id == null ? null : String(row.attempt_target_id),
      failed_attempts: Number(row.failed_attempts ?? 0),
      failed_at: row.failed_at == null ? null : Number(row.failed_at),
    }));
  }

  async getEvidenceTime(id: string): Promise<number | undefined> {
    const db = await this.query();
    const row = await db.get("SELECT evidence_at FROM memory_evidence_times WHERE memory_id = ?", id) as { evidence_at?: number } | null;
    return row?.evidence_at;
  }

  async recordEvidenceTime(id: string, at: number | undefined): Promise<void> {
    if (at === undefined) return;
    const db = await this.query();
    await db.run(`INSERT INTO memory_evidence_times (memory_id, evidence_at) VALUES (?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET evidence_at = excluded.evidence_at`, id, at);
  }

  // Bound the daily scan by changed rows. Never feed unresolved cases back
  // into automatic maintenance, even if their conflict is non-blocking.
  async dreamCandidates(after: number, afterId: string, before: number, threshold: number) {
    const db = await this.query();
    const eligible = `status='active' AND kind <> 'script' AND source='auto' AND review_note IS NULL
      AND NOT EXISTS (SELECT 1 FROM memory_conflicts c
        WHERE c.memory_id=memories.id AND c.memory_version=memories.version)`;
    const rows = await db.all(`SELECT * FROM memories WHERE ${eligible} AND project_id=?
      AND (updated_at > ? OR (updated_at = ? AND id > ?)) AND updated_at < ?
      ORDER BY updated_at, id LIMIT 10`, this.scope, after, after, afterId, before) as Record<string, unknown>[];
    const pairs: [MemoryRecord, MemoryRecord][] = [];
    const used = new Set<string>();
    for (const row of rows) {
      const a = rowToRecord(row);
      if (used.has(a.id)) continue;
      const neighbors = await db.all(`SELECT *, 1 - vector_distance_cos(vector,
        (SELECT vector FROM memories WHERE id=?)) AS score FROM memories
        WHERE ${eligible} AND category=? AND kind=? AND project_id=? AND id<>?
        ORDER BY (title = ?) DESC, score DESC, id LIMIT 12`, a.id, a.category, a.kind!, a.project_id!, a.id, a.title) as Record<string, unknown>[];
      const match = neighbors.find(b => Number(b.score) >= threshold && !used.has(String(b.id)));
      if (!match) continue;
      const b = rowToRecord(match);
      used.add(a.id);
      used.add(b.id);
      pairs.push([a,b]);
    }
    const last = rows.at(-1);
    return { pairs, cursor: last && rows.length === 10
      ? { at: Number(last.updated_at), id: String(last.id) }
      : { at: before, id: "" } };
  }

  async findNearest(vector: Float32Array, limit = 1, script = false): Promise<NearestMemory[]> {
    const db = await this.query();
    const json = JSON.stringify(Array.from(vector));
    const rows = (await db.all(
      `SELECT id, version, title, content, source,
              CASE WHEN ${AVAILABLE_MEMORY} THEN 1 ELSE 0 END AS available,
              1 - vector_distance_cos(vector, vector32(?)) AS similarity
       FROM memories
       WHERE status = 'active' AND project_id = ? AND kind ${script ? "=" : "<>"} 'script'
       ORDER BY vector_distance_cos(vector, vector32(?)) ASC
       LIMIT ?`,
      json,
      this.scope,
      json,
      limit
    )) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      version: Number(row.version),
      available: Number(row.available) === 1,
      title: String(row.title),
      content: String(row.content),
      source: String(row.source) as MemorySource,
      similarity: Math.max(0, Math.min(1, Number(row.similarity))),
    }));
  }

  /**
   * BM25 + vector RRF hybrid search over active memories, with optional
   * minimum relevance threshold and related-file path boost.
   */
  async search(
    query: string,
    vector: Float32Array,
    limit: number,
    options: boolean | SearchOptions = false
  ): Promise<MemorySearchHit[]> {
    const opts: SearchOptions =
      typeof options === "boolean" ? { includeConflicts: options } : options;
    const includeConflicts = opts.includeConflicts ?? false;
    const minScore = includeConflicts ? 0 : (opts.minScore ?? 0);
    const relatedFile = opts.relatedFile?.trim() || undefined;
    const tentativePenalty =
      !includeConflicts &&
      typeof opts.tentativeScorePenalty === "number" &&
      opts.tentativeScorePenalty > 0 &&
      opts.tentativeScorePenalty < 1
        ? opts.tentativeScorePenalty
        : 1;

    const db = await this.connection();
    const json = JSON.stringify(Array.from(vector));
    const active = includeConflicts ? "status = 'active' AND project_id = ?" : AVAILABLE_MEMORY;
    const scopeArgs = includeConflicts ? [this.scope] : [];
    const candidateLimit = Math.max(limit * 4, 30);
    const candidateIds = new Set<string>();

    // A busy shared store must not crowd local candidates out before reranking.
    const localPool = Boolean(this.scope) && !includeConflicts;
    for (const local of localPool ? [false, true] : [false]) {
      const vectorRows = await db.all(
        `SELECT id FROM memories WHERE ${active}${local ? " AND project_id = ?" : ""}
         ORDER BY vector_distance_cos(vector, vector32(?)) ASC LIMIT ?`,
        ...scopeArgs, ...(local ? [this.scope] : []), json, local ? limit : candidateLimit
      );
      for (const row of vectorRows) candidateIds.add(String(row.id));
    }

    const tokens = tokenize(query);
    for (const token of tokens) {
      const pattern = `%${escapeLike(token)}%`;
      const rows = (await db.all(
        `SELECT id FROM memories
         WHERE ${active}
           AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR related_files LIKE ? ESCAPE '\\')
         LIMIT ?`,
        ...scopeArgs, pattern,
        pattern,
        pattern,
        candidateLimit
      )) as Array<{ id?: string }>;
      for (const row of rows) {
        if (row.id) candidateIds.add(String(row.id));
      }
    }

    if (relatedFile) {
      const normalizedTarget = normalizeFilePath(relatedFile);
      const base = normalizedTarget.split("/").pop() ?? normalizedTarget;
      const stem = base.replace(/\.[^.]+$/, "");
      const filePattern = `%${escapeLike(stem.length >= 3 ? stem : base)}%`;
      const fileRows = (await db.all(
        `SELECT id FROM memories
         WHERE ${active} AND project_id = ? AND related_files != '[]' AND lower(related_files) LIKE ? ESCAPE '\\'
         LIMIT ?`,
        ...scopeArgs, this.scope, filePattern,
        candidateLimit
      )) as Array<{ id?: string }>;
      for (const row of fileRows) {
        if (row.id) candidateIds.add(String(row.id));
      }
    }

    const ids = [...candidateIds];
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = (await db.all(
      `SELECT *, 1 - vector_distance_cos(vector, vector32(?)) AS similarity
       FROM memories
       WHERE ${active} AND id IN (${placeholders})`,
      json,
      ...scopeArgs, ...ids
    )) as Array<Record<string, unknown>>;

    interface ScoredCandidate {
      record: MemoryRecord;
      vectorSim: number;
      bm25: number;
      keywordCoverage: number;
      fileMatched: boolean;
      relevance: number;
    }

    const docs = rows.map((row) => {
      const record = rowToRecord(row);
      const vectorSim = Math.max(0, Math.min(1, Number(row.similarity)));
      const titleLower = record.title.toLowerCase();
      const contentLower = record.content.toLowerCase();
      const filesLower = record.related_files.join(" ").toLowerCase();
      const docLen = Math.max(1, titleLower.length * 2 + contentLower.length + filesLower.length);
      return { record, vectorSim, titleLower, contentLower, filesLower, docLen };
    });

    const N = docs.length;
    const avgDocLen = docs.reduce((sum, d) => sum + d.docLen, 0) / Math.max(1, N);
    const df = new Map<string, number>();
    for (const token of tokens) {
      let count = 0;
      for (const doc of docs) {
        if (
          doc.titleLower.includes(token) ||
          doc.contentLower.includes(token) ||
          doc.filesLower.includes(token)
        ) {
          count++;
        }
      }
      df.set(token, count);
    }

    const k1 = 1.2;
    const b = 0.75;
    const hasKeyword = tokens.length > 0;
    const scored: ScoredCandidate[] = [];

    for (const doc of docs) {
      let bm25 = 0;
      let matchedTokens = 0;
      for (const token of tokens) {
        const tf =
          countOccurrences(doc.titleLower, token) * 2.0 +
          countOccurrences(doc.filesLower, token) * 1.5 +
          countOccurrences(doc.contentLower, token) * 1.0;
        if (tf <= 0) continue;
        matchedTokens++;
        const docFreq = df.get(token) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.docLen) / avgDocLen)));
      }
      const keywordCoverage = hasKeyword ? matchedTokens / tokens.length : 0;
      const fileMatched = relatedFile && this.isLocal(doc.record) ? filePathMatches(doc.record.related_files, relatedFile) : false;
      const baseRelevance = hasKeyword
        ? doc.vectorSim * 0.65 + keywordCoverage * 0.35
        : doc.vectorSim;
      const rawRelevance = Math.min(1, baseRelevance + (fileMatched ? 0.25 : 0));
      const penalty = doc.record.review_note === "tentative" ? tentativePenalty : 1;
      const relevance = rawRelevance * penalty;

      if (minScore > 0 && relevance < minScore) continue;
      scored.push({
        record: doc.record,
        vectorSim: doc.vectorSim,
        bm25,
        keywordCoverage,
        fileMatched,
        relevance,
      });
    }

    if (scored.length === 0) return [];

    // Reciprocal Rank Fusion across vector similarity, BM25 keyword score, and file path match.
    const vecRanked = [...scored].sort((a, b) => b.vectorSim - a.vectorSim);
    const vecRankMap = new Map(vecRanked.map((item, idx) => [item.record.id, idx + 1]));

    const bm25Ranked = scored.filter((item) => item.bm25 > 0).sort((a, b) => b.bm25 - a.bm25);
    const bm25RankMap = new Map(bm25Ranked.map((item, idx) => [item.record.id, idx + 1]));

    const RRF_K = 60;
    const fused = scored.map((item) => {
      const vecRank = vecRankMap.get(item.record.id) ?? scored.length + 1;
      const bm25Rank = bm25RankMap.get(item.record.id);
      const baseRrf =
        1 / (RRF_K + vecRank) +
        (bm25Rank !== undefined ? 1 / (RRF_K + bm25Rank) : 0) +
        (item.fileMatched ? 1 / 40 : 0);
      const penalty = item.record.review_note === "tentative" ? tentativePenalty : 1;
      return { ...item, rrf: baseRrf * penalty * (this.isLocal(item.record) ? 1.08 : 1) };
    });

    fused.sort((a, b) => b.rrf - a.rrf || b.relevance - a.relevance);
    return fused.slice(0, limit).map((item) => ({
      ...item.record,
      similarity: item.relevance,
    }));
  }

  /** Fast exact/suffix-aware file lookup for action-cue recall without embedding overhead. */
  async findByRelatedFile(
    relatedFile: string,
    limit: number,
    tentativeScorePenalty = 1
  ): Promise<MemorySearchHit[]> {
    const trimmed = relatedFile.trim();
    if (!trimmed || limit <= 0) return [];
    const db = await this.connection();
    const normalizedTarget = normalizeFilePath(trimmed);
    const base = normalizedTarget.split("/").pop() ?? normalizedTarget;
    const stem = base.replace(/\.[^.]+$/, "");
    const filePattern = `%${escapeLike(stem.length >= 3 ? stem : base)}%`;
    const candidateLimit = Math.max(limit * 6, 30);
    const rows = (await db.all(
      `SELECT * FROM memories
       WHERE ${AVAILABLE_MEMORY} AND project_id = ? AND related_files != '[]' AND lower(related_files) LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT ?`,
      this.scope, filePattern,
      candidateLimit
    )) as Array<Record<string, unknown>>;

    const penalty =
      typeof tentativeScorePenalty === "number" && tentativeScorePenalty > 0 && tentativeScorePenalty < 1
        ? tentativeScorePenalty
        : 1;

    const hits: MemorySearchHit[] = [];
    for (const row of rows) {
      const record = rowToRecord(row);
      if (!filePathMatches(record.related_files, trimmed)) continue;
      const similarity = record.review_note === "tentative" ? penalty : 1;
      hits.push({ ...record, similarity });
    }

    hits.sort((a, b) => {
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      const aProtected = a.source !== "auto" ? 1 : 0;
      const bProtected = b.source !== "auto" ? 1 : 0;
      if (bProtected !== aProtected) return bProtected - aProtected;
      return b.updated_at - a.updated_at;
    });
    return hits.slice(0, limit);
  }

  async listActiveTitles(limit: number): Promise<Array<Pick<MemoryRecord, "id" | "category" | "title" | "kind" | "project_name" | "project_id"> & { recent?: boolean }>> {
    const db = await this.connection();
    if (limit <= 0) return [];
    const scoped = this.readOnlySchema?.hasProject !== false;
    const kindSelect = this.readOnlySchema?.hasKind === false ? "" : ", kind";
    const projectSelect = scoped ? ", project_name, project_id" : "";
    const totalRow = (await db.get(
      `SELECT COUNT(*) AS count FROM memories WHERE ${AVAILABLE_MEMORY}`
    )) as { count?: number } | null;
    const total = Number(totalRow?.count ?? 0);
    const mapRow = (row: Record<string, unknown>) => ({
      id: String(row.id),
      category: String(row.category) as MemoryCategory,
      kind: readKind(row),
      project_id: String(row.project_id ?? ""), project_name: String(row.project_name ?? ""),
      title: String(row.title),
    });
    if (total <= limit) {
      const rows = (await db.all(
        `SELECT id, category, title${kindSelect}${projectSelect} FROM memories
         WHERE ${AVAILABLE_MEMORY}
         ORDER BY ${scoped ? "(project_id = ?) DESC," : ""} created_at ASC, id ASC
         LIMIT ?`,
        ...(scoped ? [this.scope] : []), limit
      )) as Array<Record<string, unknown>>;
      return rows.map(mapRow);
    }
    const recentQuota = Math.min(30, Math.max(1, Math.floor(limit / 5)));
    const recentRows = (await db.all(
      `SELECT id, category, title${kindSelect}${projectSelect} FROM memories
       WHERE ${AVAILABLE_MEMORY}
       ORDER BY ${scoped ? "(project_id = ?) DESC," : ""} updated_at DESC, id DESC
       LIMIT ?`,
      ...(scoped ? [this.scope] : []), recentQuota
    )) as Array<Record<string, unknown>>;
    const recent = recentRows.map((row) => ({ ...mapRow(row), recent: true }));
    const remaining = limit - recent.length;
    if (remaining <= 0) return recent.slice(0, limit);
    const recentIds = recent.map((entry) => entry.id);
    const placeholders = recentIds.map(() => "?").join(",");
    const historicalRows = (await db.all(
      `SELECT id, category, title${kindSelect}${projectSelect} FROM memories
       WHERE ${AVAILABLE_MEMORY} AND id NOT IN (${placeholders})
       ORDER BY ${scoped ? "(project_id = ?) DESC," : ""} created_at ASC, id ASC
       LIMIT ?`,
      ...recentIds, ...(scoped ? [this.scope] : []), remaining
    )) as Array<Record<string, unknown>>;
    return [...historicalRows.map(mapRow), ...recent];
  }

  async countActive(): Promise<number> {
    const db = await this.connection();
    const row = (await db.get("SELECT COUNT(*) AS count FROM memories WHERE status = 'active'")) as
      | { count?: number }
      | null;
    return Number(row?.count ?? 0);
  }

  async listActive(): Promise<MemoryRecord[]> {
    const db = await this.connection();
    const filter = this.readOnlySchema?.hasRecallFlag === false ? "status = 'active'" : AVAILABLE_MEMORY;
    const rows = (await db.all(
      `SELECT * FROM memories WHERE ${filter} ORDER BY updated_at DESC`
    )) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  }

  async listArchived(): Promise<MemoryRecord[]> {
    const db = await this.connection();
    const rows = (await db.all(
      "SELECT * FROM memories WHERE status = 'archived' ORDER BY updated_at DESC"
    )) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  }

  async listAll(): Promise<MemoryRecord[]> {
    const db = await this.connection();
    return (await db.all("SELECT * FROM memories ORDER BY updated_at DESC")).map(rowToRecord);
  }
}
