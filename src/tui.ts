import type { Plugin } from "@opencode/plugin/tui";
// These modules are supplied by OpenCode's TUI runtime, never by the server.
// @ts-ignore optional host peer
import { createElement, insert, setProp } from "@opentui/solid";
// @ts-ignore optional host peer
import { createSignal, onCleanup, createEffect } from "solid-js";
import { activityLine, activityRpc, type Activity } from "./activity.js";

const plugin: Plugin.Definition = {
  id: "opencode-cortex:tui",
  setup(ctx) {
    if (typeof ctx.client.rpc !== "function") return;
    const client = ctx.client.rpc(activityRpc);
    const warned = new Map<string, number>();
    async function read(id: string): Promise<Activity> {
      const raw = await client.read(id, { location: ctx.location, signal: AbortSignal.timeout(2500) });
      return JSON.parse(String(raw));
    }
    ctx.keymap.layer(() => ({ mode: "global", commands: [{
      id: "cortex.memory", palette: true, group: "Cortex", title: "查看本次会话记忆", slash: { name: "memory" },
      run: async () => {
        const route = ctx.ui.router.current();
        const state = route.type === "session" ? await read(route.sessionID).catch(() => null) : undefined;
        await ctx.ui.dialog.alert({
          title: "Cortex · 当前服务运行期间的会话记忆",
          message: state ? [
            activityLine(state),
            `自动召回 ${state.recalled} · 自动新增 ${state.added} · 更新 ${state.updated}`,
            state.title && "最近新增：" + state.title,
            state.detail && "最近提取：" + state.detail,
          ].filter(Boolean).join("\n") : state === null ? "记忆服务暂不可用" : "请先打开会话",
        });
      },
    }] }));
    return ctx.ui.slot({ append: "sidebar.content", render: props => {
      const node = createElement("text");
      createEffect(() => setProp(node, "fg", ctx.theme.text.base ?? ctx.theme.text.default));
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
          setLine("记忆 · " + (state ? activityLine(state) : "服务暂不可用"));
          if (state && state.failures >= 2 && state.warning && warned.get(id) !== state.warning) {
            warned.set(id, state.warning);
            ctx.ui.toast.show({ variant: "warning", message: "记忆提取连续失败，输入 /memory 查看", sessionID: id });
          }
          timer = setTimeout(refresh, state?.due ? 1000 : 3000);
        }
        void refresh();
        onCleanup(() => { stopped = true; clearTimeout(timer); });
      });
      return node;
    } });
  },
};
export default plugin;
