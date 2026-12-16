import { readFileSync } from "node:fs";
import { createReadOnlyRuntime, createRuntime } from "./runtime.js";
import { MemoryError } from "./errors.js";

async function write(cwd: string, request: Request) {
  const data = (await request.json()) as Record<string, unknown>;
  const { action, id, version, title, category, content, related_files, revision } = data;
  if (action !== "add" && (typeof id !== "string" || typeof version !== "number"))
    throw new MemoryError("invalid_action", "缺少记忆 ID 或版本");
  const { service } = createRuntime(cwd);
  try {
    if (action === "unarchive" || action === "confirm" || action === "restore") {
      return await service.manage(
        action,
        id as string,
        version as number,
        typeof revision === "number" ? revision : undefined,
      );
    }
    if (action === "delete")
      return await service.mutate({ action, id: id as string, version: version as number }, "human");
    if (
      (action !== "add" && action !== "update") ||
      typeof title !== "string" ||
      typeof content !== "string" ||
      typeof category !== "string" ||
      !Array.isArray(related_files)
    )
      throw new MemoryError("invalid_action", "请检查标题、正文和分类");
    return await service.mutate(
      {
        action,
        title,
        content,
        category,
        related_files,
        ...(action === "update" ? { id: id as string, version: version as number } : {}),
      },
      "human",
    );
  } finally {
    await service.close();
  }
}

export function serveMemories(cwd: string) {
  const path = "/" + crypto.randomUUID() + "/";
  const page = readFileSync(new URL("../scripts/memory.html", import.meta.url), "utf8");
  const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  let busy = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    maxRequestBodySize: 65536,
    async fetch(request, host): Promise<Response> {
      const url = new URL(request.url);
      const address = "127.0.0.1:" + host.port;
      const origin = request.headers.get("origin");
      const writing = request.method === "POST" && url.pathname === path + "write";
      if (
        request.headers.get("host") !== address ||
        (origin !== null && origin !== "http://" + address) ||
        (request.method !== "GET" && !writing) ||
        (writing && (!origin || request.headers.get("content-type") !== "application/json"))
      ) {
        return new Response(null, { status: 403, headers });
      }
      if (url.pathname === path)
        return new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      try {
        if (writing) {
          if (busy) return new Response("另一项操作正在保存，请稍后重试。", { status: 409, headers });
          busy = true;
          try {
            return Response.json(await write(cwd, request), { headers });
          } finally {
            busy = false;
          }
        }
        if (url.pathname !== path + "data" && url.pathname !== path + "history")
          return new Response(null, { status: 404, headers });
        const { project, store } = createReadOnlyRuntime(cwd);
        try {
          if (url.pathname === path + "history")
            return Response.json((await store?.listHistory(url.searchParams.get("id") ?? "")) ?? [], {
              headers,
            });
          const items = (await store?.listAll()) ?? [];
          const conflicts = new Map(
            ((await store?.listConflictSummaries()) ?? []).map((c) => [c.id, c.blocksRecall]),
          );
          const stats = await store?.getRecallStats();
          return Response.json(
            {
              name: project.name,
              items: items.map((m) => ({
                ...m,
                ...stats?.get(m.id),
                conflict: conflicts.get(m.id),
              })),
            },
            { headers },
          );
        } finally {
          await store?.close();
        }
      } catch (err) {
        if (err instanceof MemoryError && err.code !== "embedding_error")
          return new Response(err.message, { status: err.code === "version_conflict" ? 409 : 400, headers });
        return new Response(
          writing ? "保存失败，请检查模型缓存、数据库占用和配置。" : "读取失败，请检查数据库占用和加密配置。",
          { status: 500, headers },
        );
      }
    },
  });
  return { url: "http://127.0.0.1:" + server.port + path, stop: () => server.stop(true) };
}
