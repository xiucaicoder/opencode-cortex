import type { ExtractionOutcome } from "./extraction.js";

export const activityRpc = {
  id: "opencode-cortex.activity.v1",
  methods: { read: { input: { type: "string" }, output: { type: "string" } } },
  events: {},
} as const;

export type Activity = {
  phase: string; due: number; recalled: number; added: number; updated: number;
  failures: number; warning: number; title: string; titleAt: number; detail: string;
};

export class Activities {
  private sessions = new Map<string, Activity>();
  constructor(private enabled: boolean) {}

  get(id: string): Activity {
    return this.sessions.get(id) ?? {
      phase: this.enabled ? "等待对话" : "自动提取已关闭", due: 0, recalled: 0,
      added: 0, updated: 0, failures: 0, warning: 0, title: "", titleAt: 0, detail: "",
    };
  }
  remove(id: string) { this.sessions.delete(id); }

  set(id: string, phase: string, due = 0) {
    const state = this.get(id);
    if (this.enabled) Object.assign(state, { phase, due });
    this.sessions.set(id, state);
    return state;
  }
  recall(id: string, hits: number) {
    this.set(id, "已召回 " + hits + " 条").recalled += hits;
  }
  finish(id: string, result: ExtractionOutcome, retryAt?: number) {
    const s = this.set(id, "本轮无需记录");
    s.failures = result.status === "failed" ? s.failures + 1 : 0;
    if (s.failures === 2) s.warning = Date.now();
    s.added += result.added ?? 0;
    s.updated += result.updated ?? 0;
    if (result.lastTitle) {
      s.title = result.lastTitle;
      s.titleAt = Date.now();
    }
    if (result.status === "failed") s.phase = retryAt ? "失败，等待重试" : "重试已用尽";
    else if (result.hasMore) s.phase = "继续提取";
    else if (result.status === "skipped") s.phase = result.reason === "too_short" ? "等待更多内容" : "本轮跳过";
    else if (result.dryRun) s.phase = "试运行，未写入";
    else if (result.added || result.updated) s.phase = `新增 ${result.added ?? 0} · 更新 ${result.updated ?? 0}`;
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
  if (s.title && s.phase.startsWith("新增") && now - s.titleAt < 8000)
    return "已记住 " + [...s.title.replace(/\s+/g, " ")].slice(0, 12).join("");
  return s.phase;
}
