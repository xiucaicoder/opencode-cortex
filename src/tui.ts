import { memoryPage } from "./memory-page.js";
import { inspectHistoryItem } from "./management-ui.js";
import type { Plugin } from "@opencode/plugin/tui";
// These modules are supplied by OpenCode's TUI runtime, never by the server.
// @ts-ignore optional host peer
import { createElement, insert, setProp } from "@opentui/solid";
// @ts-ignore optional host peer
import { createSignal, onCleanup, createEffect } from "solid-js";
import { sidebarLine, activityRpc, type Activity, type SessionEntry, type SessionHistory } from "./activity.js";

const plugin: Plugin.Definition = {
  id: "opencode-cortex:tui",
  setup(ctx) {
    if (typeof ctx.client.rpc !== "function") return;
    const client = ctx.client.rpc(activityRpc);
    async function read(id: string): Promise<Activity> {
      const raw = await client.read(id, { location: ctx.location, signal: AbortSignal.timeout(2500) });
      return JSON.parse(String(raw));
    }
    async function manage<T>(action: string, args?: object): Promise<T> {
      const raw = await client.manage(JSON.stringify({ action, ...args }), { location: ctx.location });
      const response = JSON.parse(String(raw));
      if (response.error) throw new Error(response.error);
      return response.value;
    }
    const unregister = ctx.ui.router.register({ name: "memory", render: ({ data }) => {
      const id = data?.sessionID;
      return memoryPage(ctx, manage, async () => id ? read(id) : undefined, () => ctx.ui.router.navigate(id ? { type: "session", sessionID: id } : { type: "home" }));
    } });
    let opened = false;
    async function open(id?: string, kind?: keyof SessionHistory) {
      if (!kind) {
        const back = ctx.ui.router.current();
        if (back.type === "plugin" && back.name === "memory") return;
        return ctx.ui.router.navigate({ type: "plugin", name: "memory", data: { sessionID: id } });
      }
      if (opened) return;
      opened = true;
      try {
        if (id && kind) {
          const load = async (): Promise<SessionEntry[]> => {
            const raw = await client.history(id, { location: ctx.location, signal: AbortSignal.timeout(3000) });
            return (JSON.parse(String(raw)) as SessionHistory)[kind];
          };
          const title = kind === "recalled" ? "本次会话召回" : "本次会话新增";
          const dialog = ctx.ui.dialog;
          let items = await load();
          while (true) {
            if (!items.length) return await dialog.alert({ title, message: "当前会话暂无记录" });
            const selected = await dialog.select({
              title: title + " · 最近 " + items.length + " 条",
              placeholder: "搜索标题或内容",
              options: items.map((item, i) => ({
                title: item.title, value: i, description: item.trigger,
                footer: new Date(item.at).toLocaleTimeString("zh-CN", { hour12: false }),
              })),
              search: (q, rows) => rows.filter(row =>
                (row.title + " " + items[row.value]!.content).toLowerCase().includes(q.trim().toLowerCase())),
            });
            if (selected === undefined) return;
            const entry = items[selected]!;
            await inspectHistoryItem(dialog, manage, entry);
            // Archived items disappear and edits show up immediately.
            items = await load();
          }
        }
      } catch {
        await ctx.ui.dialog.alert({ title: "记忆管理", message: "无法读取共享记忆，请检查插件是否已重启" });
      } finally { opened = false; }
    }
    ctx.keymap.layer(() => ({ mode: "global", commands: [{
      id: "cortex.memory", palette: true, group: "Cortex", title: "管理跨项目记忆", slash: { name: "memory" },
      run: () => {
        const route = ctx.ui.router.current();
        return open(route.type === "session" ? route.sessionID : undefined);
      },
    }] }));
    const removeSidebar = ctx.ui.slot({ append: "sidebar.content", render: props => {
      const node = createElement("box");
      setProp(node, "flexDirection", "column");
      setProp(node, "width", "100%");
      const [state, setState] = createSignal(undefined as Activity | null | undefined);
      const status = () => {
        const s = state();
        if (!s) return s === null ? "异常" : "加载中";
        const label = sidebarLine(s);
        return label.startsWith("已") ? "就绪" : label;
      };
      const base = () => ctx.theme.text.base ?? ctx.theme.text.default;
      const muted = () => ctx.theme.text.muted ?? ctx.theme.text.subdued ?? base();
      function row(kind?: keyof SessionHistory) {
        const line = createElement("box");
        const [hover, setHover] = createSignal(false);
        setProp(line, "flexDirection", "row");
        setProp(line, "width", "100%");
        setProp(line, "onMouseOver", () => setHover(true));
        setProp(line, "onMouseOut", () => setHover(false));
        setProp(line, "onMouseUp", (e: { button: number }) => {
          if (e.button === 0) void open(props.sessionID, kind);
        });
        insert(node, line);
        return (value: string | (() => string), grow = false, color?: () => unknown, bold = false) => {
          const text = createElement("text");
          if (grow) setProp(text, "flexGrow", 1);
          if (bold) setProp(text, "attributes", 1);
          createEffect(() => setProp(text, "fg", color ? color() : hover() ? base() : muted()));
          insert(text, value);
          insert(line, text);
        };
      }
      row()("Memory", true, base, true);
      const info = row();
      info("● ", false, () => {
        const colors = ctx.theme.text.feedback;
        const label = status();
        if (label === "异常") return colors?.error?.base ?? base();
        if (label === "整理中" || label === "待整理") return colors?.warning?.base ?? muted();
        return label === "就绪" ? colors?.success?.base ?? base() : muted();
      });
      info(status, true);
      info(() => state()?.total === undefined ? "—" : state().total + " 条");
      for (const kind of ["recalled", "added"] as const) {
        const item = row(kind);
        item(kind === "recalled" ? "  召回" : "  新增", true);
        item(() => state() ? state()[kind] + " 条" : "—");
      }
      createEffect(() => {
        const id = props.sessionID;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        setState(undefined);
        async function refresh() {
          const next = await read(id).catch(() => null);
          if (stopped) return;
          setState(next);
          timer = setTimeout(refresh, 3000);
        }
        void refresh();
        onCleanup(() => { stopped = true; clearTimeout(timer); });
      });
      return node;
    } });
    return () => { removeSidebar(); unregister(); };
  },
};
export default plugin;
