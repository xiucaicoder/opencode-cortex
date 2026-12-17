import { openManager } from "./management-ui.js";
import type { Plugin } from "@opencode/plugin/tui";
// These modules are supplied by OpenCode's TUI runtime, never by the server.
// @ts-ignore optional host peer
import { createElement, insert, setProp } from "@opentui/solid";
// @ts-ignore optional host peer
import { createSignal, onCleanup, createEffect } from "solid-js";
import { sidebarLine, activityRpc, type Activity } from "./activity.js";

const plugin: Plugin.Definition = {
  id: "opencode-cortex:tui",
  setup(ctx) {
    if (typeof ctx.client.rpc !== "function") return;
    const client = ctx.client.rpc(activityRpc);
    async function read(id: string): Promise<Activity> {
      const raw = await client.read(id, { location: ctx.location, signal: AbortSignal.timeout(2500) });
      return JSON.parse(String(raw));
    }
    let opened = false;
    async function open(id?: string) {
      if (opened) return;
      opened = true;
      try {
        await openManager(ctx.ui.dialog, async (action, args) => {
          const raw = await client.manage(JSON.stringify({ action, ...args }), { location: ctx.location });
          const response = JSON.parse(String(raw));
          if (response.error) throw new Error(response.error);
          return response.value;
        }, async () => id ? read(id) : undefined);
      } catch {
        await ctx.ui.dialog.alert({ title: "记忆管理", message: "无法读取项目记忆，请检查插件是否已重启" });
      } finally { opened = false; }
    }
    ctx.keymap.layer(() => ({ mode: "global", commands: [{
      id: "cortex.memory", palette: true, group: "Cortex", title: "管理项目记忆", slash: { name: "memory" },
      run: () => {
        const route = ctx.ui.router.current();
        return open(route.type === "session" ? route.sessionID : undefined);
      },
    }] }));
    return ctx.ui.slot({ append: "sidebar.content", render: props => {
      const node = createElement("text");
      const [hover, setHover] = createSignal(false);
      setProp(node, "onMouseOver", () => setHover(true));
      setProp(node, "onMouseOut", () => setHover(false));
      setProp(node, "onMouseUp", (e: { button: number }) => { if (e.button === 0) void open(props.sessionID); });
      createEffect(() => setProp(node, "fg", (hover() ? ctx.theme.text.base : ctx.theme.text.muted)
        ?? ctx.theme.text.subdued ?? ctx.theme.text.base ?? ctx.theme.text.default));
      const [line, setLine] = createSignal("");
      insert(node, line);
      createEffect(() => {
        const id = props.sessionID;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        setLine("");
        async function refresh() {
          const state = await read(id).catch(() => null);
          if (stopped) return;
          setLine("记忆 · " + (state ? sidebarLine(state) : "异常"));
          timer = setTimeout(refresh, 3000);
        }
        void refresh();
        onCleanup(() => { stopped = true; clearTimeout(timer); });
      });
      return node;
    } });
  },
};
export default plugin;
