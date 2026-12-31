import type { Plugin } from "@opencode/plugin/tui";
import { activityLine, type Activity } from "./activity.js";
import type { Entry, Report, Revision } from "./manager.js";
import { MAX_CONTENT_CHARS } from "./memory-service.js";

export const kinds = { knowledge: "记忆", experience: "经验", script: "脚本" };
export const filters = { active: "全部", ...kinds, recalled: "最近召回", tentative: "待确认", conflict: "冲突", archived: "已归档" };

export function sourceSession(ref: string | null) {
  return ref?.match(/^opencode-session:(ses_[a-zA-Z0-9_-]+)\/message:/)?.[1];
}

export function displayTitle(m: Entry) {
  return m.title.replace(/^【(?:经验|脚本)】/, "") || m.title;
}

export function experienceText(content: string) {
  return content.replace(/(^|[。；;]|\n+)[ \t]*(适用(?:场景|条件)?|前置条件|(?:关键)?步骤|踩坑|注意事项|验证(?:结果)?|例外)[：:][ \t]*/g,
    (_, sep, label) => (sep ? sep.trimEnd() + "\n\n" : "") + label + "\n");
}

export const options = (labels: Record<string, string>) => Object.entries(labels).map(([value, title]) => ({ value, title }));
export const stamp = (t: number) => new Date(t).toLocaleString("zh-CN", { hour12: false });
const short = (t: number) => stamp(t).split(" ").pop();
type Dialog = Plugin.Context["ui"]["dialog"];
export type Call = <T>(action: string, args?: object) => Promise<T>;

const reasons: Record<string, string> = {
  not_adopted: "未获确认且证据不足", evidence_incompatible: "证据不符", uncertain_user: "用户表述不确定",
  duplicate: "重复", duplicate_update: "重复更新", conflict: "冲突", evidence_redacted: "引文已脱敏",
  blocked_secret: "涉及敏感信息", evidence_index: "找不到原文", evidence_role: "来源不符",
  evidence_quote: "引用不匹配", update_unknown_id: "更新目标不存在", verify_rejected: "核验未通过",
  parse: "格式或数量限制", write: "写入校验未通过", other: "合并或超出上限",
};
const explain = (value: string) => value.replace(/[a-z_]+/g, k => reasons[k] ?? k);

export function reportText(r: Report, state?: Activity) {
  const { daily: d, dream } = r;
  const breakdown = Object.entries(d.rejected).map(([k, v]) => k + " ×" + v).join(" · ");
  const next = r.next > Date.now() ? stamp(r.next) + " 后空闲时" : "满足空闲条件时";
  return [
    r.migrationFailures ? `有 ${r.migrationFailures} 个旧库未合并，检查日志、密钥及模型设置后重启重试` : "",
    state && `本会话 · ${activityLine(state)} · 召回 ${state.recalled} 条 · 新增 ${state.added} · 更新 ${state.updated}`,
    state?.title && "最近新增 · " + state.title,
    state?.detail && "最近提取 · " + explain(state.detail),
    "\n今日自动记忆 · 新增 " + r.added + "（主动学习 " + r.learned + "） · 更新 " + r.updated + " · 召回命中 " + r.hits + " 次 · 提取失败 " + r.failed,
    d.recent.length > 0 && `后台从 ${short(d.start)} 起 · 候选 ${d.candidates} → 写入 ${d.written} · 未写入 ${d.candidates - d.written}`,
    breakdown && "原因 · " + explain(breakdown),
    "\nDreaming · " + (dream ? stamp(dream.at) + ` · 检查 ${dream.pairs} 对 · 处理 ${dream.changed} 对` : "暂无完成记录"),
    r.enabled ? "下次可执行 · " + next : "当前已停用",
    "\n今日最近提取 · 时间 / 来源会话 / 结果",
    ...d.recent.slice(0, 5).map(e => short(e.at) + "  …" + e.session.slice(-8) + "  " + explain(e.result)),
    !d.recent.length && "暂无提取记录",
  ].filter(Boolean).join("\n");
}

function detail(m: Entry | Revision) {
  return [m.source + " · v" + m.version + " · " + stamp(m.updated_at),
    "", m.content, "", m.related_files.join(" · "), m.source_ref ?? "",
    "lastRecalledAt" in m && m.lastRecalledAt ? "最近召回 " + stamp(m.lastRecalledAt) + " · " + m.recallCount + " 次" : ""].join("\n");
}

export async function edit(dialog: Dialog, call: Call, m?: Entry) {
  const title = await dialog.prompt({ title: "记忆标题", value: m && displayTitle(m) });
  if (!title?.trim()) return;
  const category = m?.category ?? "domain_rule";
  const content = await dialog.prompt({ title: `记忆正文 · 最多 ${MAX_CONTENT_CHARS} 字`, description: "Shift+Enter 换行，Enter 继续", value: m?.content });
  if (!content?.trim()) return;
  const files = await dialog.prompt({ title: "关联文件 · 每行一个，可留空", value: m?.related_files.join("\n") ?? "" });
  if (files === undefined) return;
  if (await dialog.confirm({ title: m ? "保存为新的手动版本？" : "新增记忆？", message: title + "\n\n" + content }))
    await call(m ? "update" : "add", { id: m?.id, version: m?.version, title, content, category,
      related_files: files.split(/\r?\n/).map(s => s.trim()).filter(Boolean) });
}

export async function inspectHistoryItem(
  dialog: Dialog,
  call: Call,
  entry: { id: string; title: string; content: string; trigger: string; at: number }
) {
  const live = await call<Entry | null>("get", { id: entry.id }).catch(() => null);
  const header = entry.trigger + " · " + stamp(entry.at) +
    (live?.status === "archived" ? " · 已归档" : live?.review_note === "tentative" ? " · 待确认" : "");
  const body = header + "\n\n" + (live?.content ?? entry.content);
  if (!live) {
    await dialog.alert({ title: entry.title, message: body });
    return false;
  }
  const manage = await dialog.confirm({
    title: displayTitle(live),
    message: body,
    label: { confirm: live.status === "archived" ? "管理（已归档）" : "管理 / 归档", cancel: "关闭" },
  });
  if (!manage) return false;
  await inspect(dialog, call, live);
  return true;
}

export async function inspect(dialog: Dialog, call: Call, m: Entry, action?: string) {
  const key = { id: m.id, version: m.version };
  const active = m.status === "active";
  const actions: Record<string, string> = active ? { edit: "编辑", delete: "归档" } : { unarchive: "取消归档" };
  if (active && m.review_note === "tentative") actions.confirm = "确认暂定记忆";
  if (active && m.kind === "script") actions.script = "查看脚本快照";
  actions.history = "历史版本";
  action ??= await dialog.select({ title: displayTitle(m), options: options(actions) });
  if (!action) return;
  if (action === "edit") return edit(dialog, call, m);
  if (action === "script") {
    const script = await call<{ path: string; code: string }>("script", key);
    const lines = script.code.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split("\n");
    await dialog.select({ title: "只读快照 · " + script.path,
      options: lines.map((line, i) => ({ title: (i + 1) + "  " + line, value: i })) });
    return;
  }
  if (action === "history") {
    const history = await call<Revision[]>("history", key);
    if (!history.length) return dialog.alert({ title: "历史版本", message: "暂无历史版本" });
    const version = await dialog.select({ title: "历史版本", options: history.map(h => ({
      title: "v" + h.version + " · " + h.title, description: stamp(h.updated_at), value: h.version,
    })) });
    const old = history.find(h => h.version === version);
    if (!old) return;
    if (!active || old.status !== "active") return dialog.alert({ title: old.title, message: detail(old) });
    if (await dialog.confirm({ title: "恢复此版本？", message: detail(old) }))
      await call("restore", { ...key, revision: version });
  } else if (await dialog.confirm({ title: actions[action] + "？", message: m.title })) await call(action, key);
}

export type Filter = keyof typeof filters;

export function filterEntries(items: Entry[], filter: Filter, query = "") {
  const q = query.trim().toLowerCase();
  const rows = items.filter(m => filter === "archived" ? m.status === "archived" :
    m.status === "active" && (filter === "active" || filter === m.kind ||
      (filter === "tentative" && m.review_note === "tentative") || (filter === "conflict" && m.conflict) ||
      (filter === "recalled" && m.lastRecalledAt)));
  if (filter === "recalled") rows.sort((a, b) => b.lastRecalledAt! - a.lastRecalledAt!);
  return !q ? rows : rows.filter(m =>
    [m.title, m.content, m.project_name, m.project_id, m.source, m.source_ref, m.sessionTitle, ...m.related_files]
      .join(" ").toLowerCase().includes(q));
}

export function listOffset(offset: number, index: number, total: number, visible: number) {
  return Math.max(0, Math.min(total - visible, index, Math.max(offset, index - visible + 1)));
}
