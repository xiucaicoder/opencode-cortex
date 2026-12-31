import { MemoryError } from "./errors.js";
import type { Runtime } from "./runtime.js";
import type { MemoryStore, MemoryRecord, MemoryHistoryEntry } from "./store.js";
import type { ExtractionOutcome } from "./extraction.js";

export type Entry = MemoryRecord & { sessionTitle?: string; conflict: boolean; lastRecalledAt?: number | null; recallCount?: number };
export type Revision = MemoryHistoryEntry;
type Event = { at: number; session: string; result: string };
type Daily = { start: number; candidates: number; written: number; rejected: Record<string, number>; recent: Event[] };
const dayStart = (now: number) => new Date(now).setHours(0, 0, 0, 0);

async function daily(store: MemoryStore, now: number): Promise<Daily> {
  const stats = JSON.parse(await store.getMeta("activity.daily") ?? "null") as Daily | null;
  return stats && stats.start >= dayStart(now) ? stats :
    { start: now, candidates: 0, written: 0, rejected: {}, recent: [] };
}

export async function trackExtraction(store: MemoryStore, session: string, result: ExtractionOutcome, now = Date.now()) {
  if (result.dryRun || result.status === "skipped") return;
  await store.inTransaction(async tx => {
    const stats = await daily(tx, now);
    const written = (result.added ?? 0) + (result.updated ?? 0);
    const candidates = result.candidates ?? written;
    const reasons = Object.entries(result.rejected ?? {});
    stats.candidates += candidates;
    stats.written += written;
    const other = candidates - written - reasons.reduce((n, [, count]) => n + count, 0);
    if (other > 0) reasons.push(["other", other]);
    for (const [key, count] of reasons) stats.rejected[key] = (stats.rejected[key] ?? 0) + count;
    const detail = result.status === "failed" ? "失败 " + result.reason :
      `候选 ${candidates} · 写入 ${written} ` + reasons.map(([k, v]) => k + "×" + v).join(" ");
    stats.recent.unshift({ at: now, session, result: detail });
    stats.recent.length = Math.min(5, stats.recent.length);
    await tx.setMeta("activity.daily", JSON.stringify(stats));
  });
}

type Host = Pick<Runtime, "service" | "config" | "store">;
async function report({ store, config }: Host) {
  const now = Date.now();
  const today = await store.activityStats(now, dayStart(now));
  if (!today) throw new MemoryError("unavailable", "运行统计暂不可用");
  const last = Number(await store.getMeta("dream.last"));
  const dream = JSON.parse(await store.getMeta("dream.summary") ?? "null") as
    { at: number; pairs: number; changed: number } | null;
  return { migrationFailures: store.migrationFailures, learned: today.learned, added: today.added, updated: today.updated, hits: today.hits, failed: today.failed,
    daily: await daily(store, now), dream, next: last ? last + 86400000 : 0,
    enabled: config.dreaming && config.autoExtract.enabled && !config.autoCaptureDryRun };
}
export type Report = Awaited<ReturnType<typeof report>>;

export async function manage(runtime: Host, data: Record<string, unknown>) {
  const { store, service } = runtime;
  const { action, id, version, title, category, content, related_files, revision } = data;
  if (action === "report") return report(runtime);
  if (action === "list") {
    const conflicts = new Set((await store.listConflictSummaries()).map(c => c.id));
    const recalls = await store.getRecallStats();
    return (await store.listAll()).map(m => ({ ...m, ...recalls.get(m.id), conflict: conflicts.has(m.id) }));
  }
  if (action === "get" && typeof id === "string") {
    const record = await store.getById(id);
    if (!record) return null;
    const conflicts = new Set((await store.listConflictSummaries()).map(c => c.id));
    const recalls = await store.getRecallStats();
    return { ...record, ...recalls.get(record.id), conflict: conflicts.has(record.id) };
  }
  if (action === "script" && typeof id === "string") return service.script(id);
  if (action === "history" && typeof id === "string") return store.listHistory(id);
  if (action === "add" || action === "update") {
    if (typeof title === "string" && typeof category === "string" && typeof content === "string" &&
        Array.isArray(related_files) && related_files.every(f => typeof f === "string") &&
        (action === "add" || (typeof id === "string" && typeof version === "number"))) {
      return service.mutate({ action, title, content, category, related_files,
        ...(action === "update" ? { id: id as string, version: version as number } : {}) }, "human");
    }
  }
  if (typeof id === "string" && typeof version === "number") {
    if (action === "delete") return service.mutate({ action, id, version }, "human");
    if (action === "unarchive" || action === "confirm" || action === "restore")
      return service.manage(action, id, version, typeof revision === "number" ? revision : undefined);
  }
  throw new MemoryError("invalid_action", "请检查操作、记忆内容和版本");
}

export async function managerRequest(runtime: Host, input: string) {
  try {
    if (input.length > 65536) throw new MemoryError("invalid_action", "请求过长");
    return JSON.stringify({ value: await manage(runtime, JSON.parse(input)) });
  } catch (e) {
    return JSON.stringify({ error: e instanceof MemoryError ? e.message : "无法访问项目记忆，请检查插件日志" });
  }
}
