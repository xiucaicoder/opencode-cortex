import type { Plugin } from "@opencode/plugin/tui";
import { activityLine, type Activity } from "./activity.js";
import type { Entry, Report, Revision } from "./manager.js";

const categories = { domain_rule: "业务规则", arch_decision: "架构决策", data_constraint: "数据约束", pitfall: "操作与排障" };
const filters = { active: "当前记忆", experience: "操作经验", script: "脚本", tentative: "待确认", conflict: "冲突", archived: "已归档", recalled: "最近召回", ...categories };
const options = (labels: Record<string, string>) => Object.entries(labels).map(([value, title]) => ({ value, title }));
const stamp = (t: number) => new Date(t).toLocaleString("zh-CN", { hour12: false });
const short = (t: number) => stamp(t).split(" ").pop();
type Dialog = Plugin.Context["ui"]["dialog"];
type Call = <T>(action: string, args?: object) => Promise<T>;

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
  return [categories[m.category] + " · " + m.source + " · v" + m.version + " · " + stamp(m.updated_at),
    "", m.content, "", m.related_files.join(" · "), m.source_ref ?? "",
    "lastRecalledAt" in m && m.lastRecalledAt ? "最近召回 " + stamp(m.lastRecalledAt) + " · " + m.recallCount + " 次" : ""].join("\n");
}

async function edit(dialog: Dialog, call: Call, m?: Entry) {
  const title = await dialog.prompt({ title: "记忆标题", value: m?.title });
  if (!title?.trim()) return;
  const category = await dialog.select({ title: "分类", current: m?.category, options: options(categories) });
  if (!category) return;
  const content = await dialog.prompt({ title: "记忆正文 · 最多 400 字", description: "Shift+Enter 换行，Enter 继续", value: m?.content });
  if (!content?.trim()) return;
  const files = await dialog.prompt({ title: "关联文件 · 每行一个，可留空", value: m?.related_files.join("\n") ?? "" });
  if (files === undefined) return;
  if (await dialog.confirm({ title: m ? "保存为新的手动版本？" : "新增记忆？", message: title + "\n\n" + content }))
    await call(m ? "update" : "add", { id: m?.id, version: m?.version, title, content, category,
      related_files: files.split(/\r?\n/).map(s => s.trim()).filter(Boolean) });
}

async function inspect(dialog: Dialog, call: Call, m: Entry) {
  const key = { id: m.id, version: m.version };
  const active = m.status === "active";
  await dialog.alert({ title: m.title, message: detail(m) });
  const actions: Record<string, string> = active ? { edit: "编辑", delete: "归档" } : { unarchive: "取消归档" };
  if (active && m.review_note === "tentative") actions.confirm = "确认暂定记忆";
  if (active && m.title.startsWith("【脚本】")) actions.script = "查看脚本快照";
  actions.history = "历史版本";
  const action = await dialog.select({ title: m.title, options: options(actions) });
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

export async function openManager(dialog: Dialog, call: Call, read: () => Promise<Activity | undefined>) {
  let filter: keyof typeof filters = "active";
  let current: string | undefined;
  while (true) {
    const items = await call<Entry[]>("list");
    const rows = items.filter(m => filter === "archived" ? m.status === "archived" :
      m.status === "active" && (filter === "active" || filter === m.category ||
        (filter === "script" && m.title.startsWith("【脚本】")) ||
        (filter === "experience" && (m.title.startsWith("【经验】") || (m.category === "pitfall" && !m.title.startsWith("【脚本】")))) ||
        (filter === "tentative" && m.review_note === "tentative") || (filter === "conflict" && m.conflict) ||
        (filter === "recalled" && m.lastRecalledAt)));
    if (filter === "recalled") rows.sort((a,b) => b.lastRecalledAt! - a.lastRecalledAt!);
    const commands = options({ report: "运行动态", filter: "筛选", add: "新增记忆" });
    const search = new Map(rows.map(m => [m.id, [m.title, m.content, m.category, m.source, m.source_ref, ...m.related_files].join(" ").toLowerCase()]));
    const selected = await dialog.select({
      title: "记忆管理 · " + filters[filter] + " " + rows.length,
      placeholder: "搜索标题、正文、文件或来源", current,
      options: [...commands, ...rows.map(m => ({
        value: m.id, title: m.title, description: categories[m.category],
        footer: (m.conflict ? "冲突 " : "") + (m.review_note === "tentative" ? "暂定 " : "") +
          new Date(filter === "recalled" ? m.lastRecalledAt! : m.updated_at).toLocaleDateString("zh-CN"),
      }))],
      search: (q, all) => all.filter(o => (search.get(o.value) ?? o.title).includes(q.trim().toLowerCase())),
    });
    if (!selected) return;
    current = selected;
    try {
      if (selected === "report") {
        const r = await call<Report>("report");
        await dialog.alert({ title: "运行动态", message: reportText(r, await read()) });
      } else if (selected === "filter") {
        const choice = await dialog.select({ title: "筛选记忆", current: filter, options: options(filters) });
        if (choice) { filter = choice as keyof typeof filters; current = undefined; }
      } else if (selected === "add") await edit(dialog, call);
      else {
        const entry = rows.find(m => m.id === selected);
        if (entry) await inspect(dialog, call, entry);
      }
    } catch (e) {
      await dialog.alert({ title: "操作未完成", message: e instanceof Error ? e.message : "请刷新后重试" });
    }
  }
}
