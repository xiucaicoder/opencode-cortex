import { connect, type Database, type Transaction } from "@tursodatabase/database";
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { StoreOptions } from "./store.js";
import { log } from "./logger.js";

type Row = Record<string, unknown>;

// Only copy columns known to the destination schema. Values (including vectors)
// are bound as-is, so migration never loads an embedding or generation model.
async function copyRows(tx: Transaction, table: string, rows: Row[]) {
  if (!rows.length) return;
  const columns = (await tx.all(`PRAGMA table_info(${table})`)).map(c => String(c.name))
    .filter(name => Object.hasOwn(rows[0]!, name));
  const sql = `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`;
  for (const row of rows) await tx.run(sql, ...columns.map(c => row[c]));
}

async function merge(source: Database, tx: Transaction, key: string) {
  const marker = "migrated." + key;
  if (await tx.get("SELECT 1 FROM project_meta WHERE key=?", marker)) return;
  const meta = new Map((await source.all("SELECT key,value FROM project_meta")).map(r => [String(r.key), String(r.value)]));
  for (const name of ["schema_version", "embedding_model", "embedding_dimensions", "embedding_dtype", "embedding_pooling"]) {
    const dest = await tx.get("SELECT value FROM project_meta WHERE key=?", name);
    if (!dest || dest.value !== meta.get(name)) throw new Error("incompatible database");
  }
  const tables = new Set((await source.all("SELECT name FROM sqlite_master WHERE type='table'")).map(r => r.name));
  const rows = await source.all("SELECT * FROM memories") as Row[];
  const ids = new Map<string, string>();
  const set = async (k: string, value: string) => {
    await tx.run("INSERT INTO project_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, value);
  };
  const name = meta.get("project_name") || key;
  const reserved = new Set(rows.map(r => String(r.id)));
  for (const row of rows) {
    const old = String(row.id);
    let id = old;
    while (await tx.get("SELECT 1 FROM memories WHERE id=?", id) || (id !== old && reserved.has(id)))
      id = randomBytes(8).toString("hex");
    reserved.add(id);
    ids.set(old, id);
    row.id = id;
    row.project_id = key;
    row.project_name = name;
    const script = meta.get("script." + old);
    if (script) await set("script." + id, script);
    const snapshot = meta.get("source." + old);
    if (snapshot) await set("source." + id, snapshot);
    row.kind = script ? "script" : row.kind ?? (row.category === "pitfall" || String(row.title).startsWith("【经验】") ? "experience" : "knowledge");
  }
  await copyRows(tx, "memories", rows);
  for (const table of ["memory_history", "memory_conflicts", "memory_evidence_times", "memory_stats",
    "session_state", "extraction_queue", "activity"]) {
    if (!tables.has(table)) continue;
    const data = await source.all("SELECT * FROM " + table) as Row[];
    for (const row of data) {
      if ("memory_id" in row) {
        const id = ids.get(String(row.memory_id));
        if (!id) throw new Error("missing memory");
        row.memory_id = id;
      }
      if ("session_id" in row) row.session_id = key + ":" + row.session_id;
      if (table === "memory_conflicts") row.blocks_recall ??= 0;
    }
    await copyRows(tx, table, data);
  }
  for (const field of ["overview", "dream.last", "dream.summary", "dream.cursor"]) {
    if (meta.has(field)) await set(key + ":" + field, meta.get(field)!);
  }
  await set("project." + key, JSON.stringify({ name, root: meta.get("project_path"), identity: meta.get("project_identity") }));
  await set(marker, String(rows.length));
}

// Recheck the marker inside the write transaction when multiple folders start together.
export async function migrateProjects(db: Database, options: StoreOptions) {
  if (basename(options.dbPath) !== "shared.db") return 0;
  const dir = dirname(options.dbPath);
  let failures = 0;
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || !/^[a-f0-9]{16}\.db$/.test(file.name)) continue;
    const key = file.name.slice(0, 16);
    if (await db.get("SELECT 1 FROM project_meta WHERE key=?", "migrated." + key)) continue;
    try {
      const source = await connect(join(dir, file.name), {
        readonly: true, fileMustExist: true,
        experimental: process.platform === "win32" ? ["encryption"] : ["encryption", "multiprocess_wal"],
        ...(options.encryption ? { encryption: options.encryption } : {}),
      });
      try {
        await source.exec("BEGIN");
        await db.transactionAsync(tx => merge(source, tx, key)).immediate();
      } finally { await source.close(); }
    } catch {
      failures++;
      log("shared migration deferred; check database locks, key and embedding configuration", { project: key });
    }
  }
  return failures;
}
