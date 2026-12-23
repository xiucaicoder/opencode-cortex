import type { Plugin } from "@opencode/plugin/tui";
// @ts-ignore supplied by OpenCode
import { createElement, insert, setProp, useTerminalDimensions } from "@opentui/solid";
// @ts-ignore supplied by OpenCode
import { createSignal, createMemo, batch, onMount } from "solid-js";
import type { Activity } from "./activity.js";
import type { Entry, Report } from "./manager.js";
import { kinds, listOffset, displayTitle, sourceSession, experienceText, filters, filterEntries, options, stamp, edit, inspect, reportText, type Call, type Filter } from "./management-ui.js";

function element(tag: string, props: Record<string, unknown>, ...children: unknown[]) {
  const node = createElement(tag);
  for (const [key, value] of Object.entries(props)) setProp(node, key, value);
  for (const child of children) if (child != null) insert(node, child);
  return node;
}
const box = (props: object, ...children: unknown[]) => element("box", { ...props }, ...children);
const click = (run: () => void) => ({ onMouseUp: (e: { button: number }) => { if (e.button === 0) run(); } });

export function memoryPage(ctx: Plugin.Context, call: Call, read: () => Promise<Activity | undefined>, back: () => void) {
  const size = useTerminalDimensions();
  const dialog = ctx.ui.dialog;
  const [items, setItems] = createSignal([] as Entry[]);
  const [filter, setFilter] = createSignal("active" as Filter);
  const [query, setQuery] = createSignal("");
  const [index, setIndex] = createSignal(0);
  const [offset, setOffset] = createSignal(0);
  const [preview, setPreview] = createSignal(false);
  const [message, setMessage] = createSignal("正在读取记忆…");
  const [busy, setBusy] = createSignal(false);
  const rows = createMemo((): Entry[] => filterEntries(items(), filter(), query()));
  const navigation = createMemo(() => options(filters).map(({ value, title }) => ({
    key: value as Filter, title, count: filterEntries(items(), value as Filter).length,
  })));
  let scroll: { scrollBy: (n: number) => void } | undefined;
  const selected = (): Entry | undefined => rows()[index()];
  const compact = () => size().width < 76;
  const perPage = () => Math.max(1, Math.floor((size().height - 10) / 3));

  async function reload() {
    const id = selected()?.id;
    try {
      const next = await call<Entry[]>("list");
      for (const entry of next) {
        const session = sourceSession(entry.source_ref);
        if (session) entry.sessionTitle = ctx.data.session.get(session)?.title;
      }
      batch(() => {
        setItems(next);
        setMessage("");
        const found = rows().findIndex((m: Entry) => m.id === id);
        setIndex(found < 0 ? Math.max(0, Math.min(index(), rows().length - 1)) : found);
        if (!rows().length) setPreview(false);
      });
    } catch { setMessage("读取失败，请按 R 重试"); }
  }
  async function run(task: () => Promise<void>, refresh = false) {
    if (busy()) return;
    setBusy(true);
    try { await task(); }
    catch (e) { await dialog.alert({ title: "操作未完成", message: e instanceof Error ? e.message : "请刷新后重试" }); }
    finally {
      if (refresh) await reload();
      setBusy(false);
    }
  }
  onMount(() => { void run(reload); });
  function choose(value: Filter, q = query()) {
    batch(() => { setFilter(value); setQuery(q); setIndex(0); setOffset(0); setPreview(false); });
  }
  const search = () => run(async () => {
    const q = await dialog.prompt({ title: "搜索标题、正文、文件或来源项目", value: query() });
    if (q !== undefined) choose(filter(), q.trim());
  });
  const pick = () => run(async () => {
    const f = await dialog.select({ title: "筛选记忆", current: filter(), options: options(filters) });
    if (f) choose(f as Filter);
  });
  const report = () => run(async () => {
    const r = await call<Report>("report");
    await dialog.alert({ title: "运行动态", message: reportText(r, await read()) });
  });
  const add = () => run(() => edit(dialog, call), true);
  function action(name?: string) {
    const m = selected();
    if (m && !message()) void run(() => inspect(dialog, call, m, name), true);
  }
  function move(delta: number) {
    const next = Math.max(0, Math.min(rows().length - 1, index() + delta));
    batch(() => {
      setOffset(listOffset(offset(), next, rows().length, perPage()));
      setIndex(next);
    });
  }
  function enter() {
    if (!selected()) return;
    if (compact() && !preview()) setPreview(true);
    else action();
  }
  function close() {
    if (compact() && preview()) setPreview(false);
    else back();
  }
  ctx.keymap.layer(() => ({ enabled: !busy(), commands: [
    { bind: "escape", run: close }, { bind: "return", run: enter },
    { bind: "up", run: () => move(-1) }, { bind: "down", run: () => move(1) },
    { bind: "left", run: () => move(-perPage()) }, { bind: "right", run: () => move(perPage()) },
    { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, size().height - 14)) },
    { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, size().height - 14)) },
    { bind: "/", run: search }, { bind: "f", run: pick }, { bind: "n", run: add },
    { bind: "r", run: () => run(reload) }, { bind: "d", run: report },
  ] }));

  const root = box({ width: "100%", height: "100%" });
  insert(root, () => {
    const { width, height } = size();
    const wide = width >= 104 && height >= 24;
    const bg = ctx.theme.background;
    const base = ctx.theme.text.base;
    const muted = ctx.theme.text.muted;
    const accent = ctx.theme.text.action.primary.selected;
    const panel = bg.raised.base;
    const text = (value: string, fg = base, bold = false, props = {}) =>
      element("text", { fg, attributes: bold ? 1 : 0, flexShrink: 0, ...props }, value);
    const button = (label: string, handler: () => void) =>
      box({ ...click(handler), paddingX: 1, backgroundColor: bg.raised.high }, text(label, base, true));
    const row = { flexDirection: "row", gap: 1, flexShrink: 0 };
    const space = () => box({ flexGrow: 1 });
    const page = perPage();
    const start = listOffset(offset(), index(), rows().length, page);
    const list: Entry[] = rows();
    const current = selected();
    const sidebar = wide ? box({ width: 20, padding: 1, backgroundColor: panel },
      ...navigation().map(({ key: value, title, count }: { key: Filter; title: string; count: number }) => {
        const active = value === filter();
        const group = value === "active" ? "内容" : value === "recalled" ? "管理" : "";
        return box({}, group ? text(group, muted, true, { marginTop: value === "active" ? 0 : 1, marginBottom: 1 }) : null,
          box({ ...row, ...click(() => choose(value)), backgroundColor: active ? bg.selection : panel },
            text((active ? "▸ " : "  ") + title, base, active), space(),
            text(String(count), muted)));
      })) : null;
    const badge = (m: Entry) => kinds[m.kind ?? "knowledge"] + (m.conflict ? " · 冲突" : m.review_note === "tentative" ? " · 待确认" : "");
    const results = box({ width: compact() ? "100%" : "40%", padding: 1, backgroundColor: panel,
      onMouseScroll: (e: { scroll: { direction: string } }) => move(e.scroll.direction === "up" ? -1 : 1) },
      box(row, text(filters[filter() as Filter] + "  " + list.length, base, true), space(),
        text(filter() === "recalled" ? "召回时间 ↓" : "更新时间 ↓", muted)),
      text(query() ? "搜索 · " + query() : " ", muted, false, { height: 1, truncate: true }),
      message() || !list.length ? text(message() || (query() ? "没有匹配项，点击清除重试" : "暂无记忆"), muted) : null,
      ...list.slice(start, start + page).map((m, i) => {
        const active = start + i === index();
        const at = filter() === "recalled" ? m.lastRecalledAt! : m.updated_at;
        return box({ height: 3, ...click(() => { setIndex(start + i); setPreview(true); }) },
          box({ backgroundColor: active ? bg.selection : panel, paddingX: 1 },
            text(displayTitle(m).replace(/\s+/g, " "), base, active, { height: 1, truncate: true }),
            box(row, text(badge(m), muted), space(), text(new Date(at).toLocaleDateString("zh-CN"), muted))));
      }),
      space(), box(row, button("‹", () => move(-page)), space(),
        text((list.length ? index() + 1 : 0) + " / " + list.length, muted),
        space(), button("›", () => move(page))));
    scroll = undefined;
    function detail(m: Entry) {
      const sessionID = sourceSession(m.source_ref);
      const source = sessionID ? box({ marginTop: 1, ...click(() => void run(async () => {
        if (!ctx.data.session.get(sessionID)) await ctx.data.session.sync(sessionID).catch(() => {});
        if (!ctx.data.session.get(sessionID)) return dialog.alert({ title: "来源会话", message: "会话不存在或暂不可用" });
        ctx.ui.router.navigate({ type: "session", sessionID });
      })) }, text("↗ " + (m.sessionTitle || "打开来源会话"), accent)) :
        m.source_ref ? text("\n来源  " + m.source_ref, muted) : null;
      const body = element("scrollbox", { flexGrow: 1, flexBasis: 0 },
          text(displayTitle(m), base, true), text(stamp(m.updated_at) + (m.conflict ? " · 冲突" : "") +
            (m.review_note === "tentative" ? " · 待确认" : ""), muted),
          text("\n" + (m.kind === "experience" ? experienceText(m.content) : m.content)),
          m.related_files.length ? text("\n关联文件\n" + m.related_files.join("\n"), muted) : null,
          m.project_name ? text("\n来源项目  " + m.project_name + " · " + m.project_id?.slice(0, 6), muted) : null,
          source,
          text("\n" + (m.lastRecalledAt ? "最近召回  " + stamp(m.lastRecalledAt) + " · " + m.recallCount + " 次" : "暂无召回记录"), muted));
      scroll = body;
      const active = m.status === "active";
      return box({ flexGrow: 1, flexBasis: 0, backgroundColor: panel, padding: 1, gap: 1 },
        box(row, text(kinds[m.kind ?? "knowledge"], accent, true), space(), text("v" + m.version + " · " + ({auto: "自动", manual: "手动", import: "导入"})[m.source], muted)),
        body,
        box({ ...row, flexWrap: "wrap" },
          active ? button("编辑", () => action("edit")) : button("取消归档", () => action("unarchive")),
          active && m.review_note === "tentative" ? button("确认", () => action("confirm")) : null,
          active && m.kind === "script" ? button("脚本", () => action("script")) : null,
          button("历史", () => action("history")), active ? button("归档", () => action("delete")) : null));
    }
    return box({ width: "100%", height: "100%", paddingX: 1, gap: 1 },
      box({ ...row, flexWrap: "wrap" }, text("Memory", accent, true), space(),
        button("搜索", search), query() ? button("清除", () => choose(filter(), "")) : null,
        wide ? null : button("筛选", pick), button("新增", add), button("运行动态", report), button("返回", close)),
      box({ ...row, flexGrow: 1, flexBasis: 0 }, sidebar,
        !compact() || !preview() ? results : null,
        !compact() || preview() ? current && !message() ? detail(current) :
          box({ flexGrow: 1, backgroundColor: panel, alignItems: "center", justifyContent: "center" }, text("选择记忆查看详情", muted)) : null),
      text((width >= 90 ? "↑↓ 选择   ←→ 翻页   " : "") + (width >= 110 ? "PgUp/PgDn 正文   " : "") +
        (width >= 64 ? "/ 搜索   F 筛选   N 新增   D 动态   " : "") + "R 刷新   Enter " +
        (compact() && !preview() ? "查看" : "操作") + "   Esc 返回", muted));
  });
  return root;
}
