import type { ExtractionOutcome } from "./extraction.js";

export const activityRpc = {
  id: "opencode-cortex.activity.v1",
  methods: { history: { input: { type: "string" }, output: { type: "string" } }, manage: { input: { type: "string" }, output: { type: "string" } }, read: { input: { type: "string" }, output: { type: "string" } } },
  events: {},
} as const;

export type Snapshot = { id: string; title: string; content: string };
export type SessionEntry = Snapshot & { at: number; trigger: string };
export type SessionHistory = { recalled: SessionEntry[]; added: SessionEntry[] };

export type Activity = {
  total?: number;
  phase: string; due: number; recalled: number; added: number; updated: number;
  title: string; detail: string;
};

/** Session counters must match the visible live list, not historical totals. */
export function withLiveCounts(state: Activity, live: SessionHistory): Activity {
  return { ...state, recalled: live.recalled.length, added: live.added.length };
}

/** Refresh snapshots from live rows and drop entries that are archived or gone. */
export async function liveHistory(
  history: SessionHistory,
  get: (id: string) => Promise<{ title: string; content: string; status?: string } | null | undefined>
): Promise<SessionHistory> {
  const refresh = async (items: SessionEntry[]) => {
    const rows = await Promise.all(items.map(item => get(item.id).catch(() => undefined)));
    return items.flatMap((item, index) => {
      const row = rows[index];
      if (!row || row.status !== "active") return [];
      return [{ ...item, title: row.title, content: row.content }];
    });
  };
  return { recalled: await refresh(history.recalled), added: await refresh(history.added) };
}

export class Activities {
  private events = new Map<string, SessionHistory>();
  private sessions = new Map<string, Activity>();
  constructor(private enabled: boolean) {}

  get(id: string): Activity {
    return this.sessions.get(id) ?? {
      phase: this.enabled ? "等待对话" : "自动提取已关闭", due: 0, recalled: 0,
      added: 0, updated: 0, title: "", detail: "",
    };
  }
  remove(id: string) { this.sessions.delete(id); this.events.delete(id); }

  history(id: string): SessionHistory {
    return this.events.get(id) ?? { recalled: [], added: [] };
  }

  private record(id: string, kind: keyof SessionHistory, items: Snapshot[], trigger: string) {
    if (!items.length) return;
    const events = this.history(id);
    const at = Date.now();
    events[kind].unshift(...items.map(item => ({ ...item, at, trigger })));
    events[kind].splice(100);
    this.events.set(id, events);
  }

  set(id: string, phase: string, due = 0) {
    const state = this.get(id);
    if (this.enabled) Object.assign(state, { phase, due });
    this.sessions.set(id, state);
    return state;
  }
  recall(id: string, items: Snapshot[], trigger: string) {
    this.record(id, "recalled", items, trigger);
    const hits = items.length;
    this.set(id, "已召回 " + hits + " 条").recalled += hits;
  }
  learned(id: string, entry: Snapshot) {
    this.record(id, "added", [entry], "主动学习");
    const s = this.set(id, "已记住 1 条");
    s.added++;
    s.title = entry.title;
  }
  finish(id: string, result: ExtractionOutcome, retryAt?: number) {
    const s = this.set(id, "本轮无需记录");
    this.record(id, "added", result.additions ?? [], "自动提取");
    s.added += result.added ?? 0;
    s.updated += result.updated ?? 0;
    if (result.lastTitle) s.title = result.lastTitle;
    if (result.status === "failed") s.phase = retryAt ? "失败，等待重试" : "重试已用尽";
    else if (result.hasMore) s.phase = "继续提取";
    else if (result.status === "skipped") s.phase = result.reason === "too_short" ? "等待更多内容" : "本轮跳过";
    else if (result.dryRun) s.phase = "试运行，未写入";
    else if (result.added || result.updated) s.phase = `已记住 ${(result.added ?? 0) + (result.updated ?? 0)} 条`;
    else if (result.conflicts) s.phase = "发现记忆冲突";
    else if (result.skippedItems) s.phase = "本轮未写入";
    s.due = retryAt ?? 0;
    s.detail = result.reason ?? [
      "候选 " + (result.candidates ?? 0), "跳过 " + (result.skippedItems ?? 0),
      ...Object.entries(result.rejected ?? {}).map(([k,v]) => k + " " + v)
    ].join(" · ");
  }
}

export function activityLine(s: Activity, now = Date.now()) {
  if (s.due) return s.phase + " " + Math.max(0, Math.ceil((s.due - now) / 1000)) + "s";
  return s.phase;
}

export function sidebarLine({ phase, due }: Activity) {
  if (phase.startsWith("已记住") || phase.startsWith("已召回") || phase === "自动提取已关闭") return phase;
  if (["等待重试", "失败，等待重试", "重试已用尽", "发现记忆冲突"].includes(phase)) return "异常";
  if (phase === "正在提取" || phase === "继续提取") return "整理中";
  return due ? "待整理" : "就绪";
}
