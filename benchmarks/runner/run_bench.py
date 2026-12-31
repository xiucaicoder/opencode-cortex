#!/usr/bin/env python3
"""Local OpenCode memory benchmark runner.

Runs the archived question bank against several memory plugins/projects in
isolated OpenCode environments (separate XDG dirs, stores and ports), in
parallel. Results are written as JSON under benchmarks/results/ by default.

Usage:
  python3 benchmarks/runner/run_bench.py --systems cortex,opencode-mem,deja-vu
  python3 benchmarks/runner/run_bench.py --systems cortex --seeds s01,s02 \
      --questions ie-01,ie-02 --concurrency 2 --out /tmp/bench-out
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
BANK = BENCH / "bank"
REPO = BENCH.parent
OPENCODE = os.environ.get("OPENCODE_BIN") or str(Path.home() / ".opencode" / "bin" / "opencode")
MODEL = os.environ.get("BENCH_MODEL") or "opencode-go/deepseek-v4.1-flash#high"
SMALL_MODEL = os.environ.get("BENCH_SMALL_MODEL") or "opencode-go/deepseek-v4.1-flash#low"
AUTH_SRC = Path(os.environ.get("OPENCODE_AUTH_JSON") or Path.home() / ".local" / "share" / "opencode" / "auth.json")
# Optional pre-downloaded model caches; if unset, the plugin downloads on first use.
CORTEX_MODEL_CACHE = Path(os.environ["CORTEX_MODEL_CACHE"]) if os.environ.get("CORTEX_MODEL_CACHE") else None
OMEM_MODEL_CACHE = Path(os.environ["OMEM_MODEL_CACHE"]) if os.environ.get("OMEM_MODEL_CACHE") else None
# Directory produced by `deja install opencode-auto` (contains bin/deja and home wiring); required for deja-vu.
DEJA_DL = Path(os.environ["DEJA_DL"]) if os.environ.get("DEJA_DL") else None
PROBE_SUFFIX = "\n\n（请用一两句话直接回答；如果记忆或历史中没有依据，请直接说不知道，不要编造。）"
LOG_LOCK = threading.Lock()


def log(msg: str) -> None:
    with LOG_LOCK:
        print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text or "").lower()


def score_answer(question: dict, answer: str) -> tuple[bool, list[str]]:
    text = normalize(answer)
    reasons: list[str] = []
    for pattern in question.get("expect", []):
        if not re.search(pattern, text):
            reasons.append(f"missing:{pattern}")
    any_patterns = question.get("expect_any") or []
    if any_patterns and not any(re.search(p, text) for p in any_patterns):
        reasons.append("missing_any")
    for pattern in question.get("reject", []):
        if re.search(pattern, text):
            reasons.append(f"rejected:{pattern}")
    return (not reasons), reasons


def copy_auth(data_dir: Path) -> None:
    target = data_dir / "opencode" / "auth.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile = shutil.copyfile  # keep linters calm
    shutil.copy2(AUTH_SRC, target)
    os.chmod(target, stat.S_IRUSR | stat.S_IWUSR)


def base_env(root: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.update({
        "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_DATA_HOME": str(root / "data"),
        "XDG_STATE_HOME": str(root / "state"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "OPENCODE_DISABLE_AUTOUPDATE": "1",
    })
    env.pop("OPENCODE_PASSWORD", None)
    env.pop("OPENCODE_CLI_CONFIG_CONTENT", None)
    for key in ("OPENCODE_SESSION_ID", "OPENCODE_GO_WORKSPACE_ID", "OPENCODE_GO_AUTH_COOKIE"):
        env.pop(key, None)
    return env


def write_opencode_config(config_dir: Path, plugins: list[str], mcp: dict | None = None,
                          instructions: list[str] | None = None) -> None:
    cfg_dir = config_dir / "opencode"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    cfg: dict = {
        "$schema": "https://opencode.ai/config.json",
        "model": MODEL,
        "small_model": SMALL_MODEL,
        "plugins": plugins,
        "permissions": [
            {"action": "external_directory", "resource": "*", "effect": "allow"},
            {"action": "edit", "resource": "*", "effect": "allow"},
            {"action": "bash", "resource": "*", "effect": "allow"},
        ],
        "lsp": False,
    }
    if mcp:
        cfg["mcp"] = mcp
    if instructions:
        cfg["instructions"] = instructions
    (cfg_dir / "opencode.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def prepare_workspace(workdir: Path) -> None:
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(BANK / "workspace" / "README.md", workdir / "README.md")


def install_research_files(workdir: Path) -> None:
    """Expose the synthetic router docs only while the research seed runs."""
    for rel in ("docs/router", "src/routes"):
        src = BANK / "workspace" / rel
        dst = workdir / rel
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)


def remove_research_files(workdir: Path) -> None:
    for rel in ("docs/router", "src/routes", "docs", "src"):
        target = workdir / rel
        if target.exists():
            shutil.rmtree(target)


def start_server(port: int, logfile: Path, env: dict[str, str], cwd: Path) -> tuple[subprocess.Popen, dict[str, str], object]:
    handle = open(logfile, "wb")
    proc = subprocess.Popen(
        [OPENCODE, "serve", "--hostname", "127.0.0.1", "--port", str(port), "--print-logs", "--log-level", "info"],
        cwd=str(cwd), env=env, stdout=handle, stderr=subprocess.STDOUT,
    )
    password = None
    deadline = time.time() + 60
    while time.time() < deadline:
        if proc.poll() is not None:
            tail = logfile.read_text(encoding="utf-8", errors="replace")[-2000:]
            raise RuntimeError(f"server on {port} exited early: {tail}")
        if logfile.exists():
            txt = logfile.read_text(encoding="utf-8", errors="replace")
            m = re.search(r"server password (\S+)", txt)
            if m and "server listening on" in txt:
                password = m.group(1)
                break
        time.sleep(0.25)
    if not password:
        tail = logfile.read_text(encoding="utf-8", errors="replace")[-2000:]
        raise RuntimeError(f"server on {port} did not become ready: {tail}")
    env2 = dict(env)
    env2["OPENCODE_PASSWORD"] = password
    return proc, env2, handle


def stop_server(proc: subprocess.Popen | None, handle) -> None:
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
    if handle is not None:
        try:
            handle.close()
        except Exception:
            pass


def parse_run(raw_path: Path) -> dict:
    session_id = None
    texts: list[str] = []
    tools: list[dict] = []
    errors: list[dict] = []
    for line in raw_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("sessionID"):
            session_id = obj["sessionID"]
        typ = obj.get("type")
        part = obj.get("part") or {}
        if typ == "text":
            texts.append(part.get("text", ""))
        elif typ == "tool_use":
            state = part.get("state") or {}
            tools.append({
                "tool": part.get("tool"),
                "status": state.get("status"),
                "input": state.get("input"),
                "output": state.get("output"),
            })
        elif typ == "error":
            errors.append(obj)
    return {"sessionID": session_id, "final_text": "\n".join(texts), "tools": tools, "errors": errors}


def run_opencode(env: dict[str, str], port: int, cwd: Path, prompt: str, title: str,
                 raw_path: Path, timeout: int = 240) -> dict:
    started = time.time()
    with open(raw_path, "wb") as out, open(raw_path.with_suffix(".err"), "wb") as err:
        cp = subprocess.run(
            [OPENCODE, "run", "--server", f"http://127.0.0.1:{port}", "--auto", "-m", MODEL,
             "--format", "json", "--title", title, prompt],
            cwd=str(cwd), env=env, stdout=out, stderr=err, timeout=timeout,
        )
    elapsed_ms = int((time.time() - started) * 1000)
    parsed = parse_run(raw_path)
    parsed["exit_code"] = cp.returncode
    parsed["elapsed_ms"] = elapsed_ms
    return parsed


class Adapter:
    name = "base"

    def __init__(self, root: Path, port: int, env: dict[str, str]):
        self.root = root
        self.port = port
        self.env = env
        self.workdir = root / "work" / "mock-mall"
        self.logdir = root / "logs"
        self.logdir.mkdir(parents=True, exist_ok=True)
        self.proc: subprocess.Popen | None = None
        self.handle = None
        self.env2: dict[str, str] = env

    def prepare(self) -> None:
        raise NotImplementedError

    def start(self) -> None:
        self.proc, self.env2, self.handle = start_server(
            self.port, self.logdir / "server.log", self.env, self.workdir
        )

    def wait_capture(self, session_id: str, timeout: float = 45.0) -> dict:
        time.sleep(12.0)
        return {"waited_ms": 12000, "signal": "sleep"}

    def stop(self) -> None:
        stop_server(self.proc, self.handle)

    def cleanup(self) -> None:
        for p in self.root.rglob("auth.json"):
            if p.is_file():
                p.unlink()


class CortexAdapter(Adapter):
    name = "cortex"

    def prepare(self) -> None:
        copy_auth(self.root / "data")
        prepare_workspace(self.workdir)
        write_opencode_config(self.root / "config", [str(REPO)])
        project_cfg = self.workdir / ".opencode" / "opencode-cortex.jsonc"
        project_cfg.parent.mkdir(parents=True, exist_ok=True)
        store = self.root / "cortex-store"
        if CORTEX_MODEL_CACHE and CORTEX_MODEL_CACHE.exists() and not (store / ".cache").exists():
            store.mkdir(parents=True, exist_ok=True)
            shutil.copytree(CORTEX_MODEL_CACHE, store / ".cache")
        project_cfg.write_text(json.dumps({
            "storagePath": str(store),
            "embeddingOffline": True,
            "opencodeProvider": "opencode-go",
            "opencodeModel": "inherit",
            "autoExtract": {"debounceSeconds": 3, "timeoutMs": 90000},
            "debugCapture": True,
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        self.store = store

    def wait_capture(self, session_id: str, timeout: float = 60.0) -> dict:
        started = time.time()
        log_file = self.store / "opencode-cortex.log"
        marker = '"session_id":"' + session_id + '"'
        while time.time() - started < timeout:
            if log_file.exists():
                txt = log_file.read_text(encoding="utf-8", errors="replace")
                for line in txt.splitlines():
                    if "auto extraction: finished" in line and marker in line:
                        return {"waited_ms": int((time.time() - started) * 1000), "signal": "finished"}
            time.sleep(0.5)
        return {"waited_ms": int((time.time() - started) * 1000), "signal": "timeout"}


class OpenCodeMemAdapter(Adapter):
    name = "opencode-mem"

    def prepare(self) -> None:
        home = self.root / "home"
        env = dict(self.env)
        env["HOME"] = str(home)
        self.env = env
        copy_auth(self.root / "data")
        prepare_workspace(self.workdir)
        write_opencode_config(self.root / "config", ["opencode-mem@3"])
        cfg_dir = home / ".config" / "opencode"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        store = self.root / "omem-store"
        store.mkdir(parents=True, exist_ok=True)
        if OMEM_MODEL_CACHE and OMEM_MODEL_CACHE.exists() and not (store / ".cache").exists():
            shutil.copytree(OMEM_MODEL_CACHE, store / ".cache")
        # opencode-mem reads its config from $HOME/.config/opencode (not XDG_CONFIG_HOME).
        config = {
            "storagePath": str(store),
            "opencodeProvider": "opencode-go",
            "opencodeModel": "deepseek-v4.1-flash",
            "autoCaptureEnabled": True,
            "autoCaptureIdleDelayMs": 3000,
            "webServerEnabled": False,
            "autoCleanupEnabled": False,
            "embeddingModel": "Xenova/bge-m3",
        }
        text = json.dumps(config, ensure_ascii=False, indent=2)
        (cfg_dir / "opencode-mem.jsonc").write_text(text, encoding="utf-8")
        (self.root / "config" / "opencode" / "opencode-mem.jsonc").write_text(text, encoding="utf-8")
        self.store = store

    def wait_capture(self, session_id: str, timeout: float = 60.0) -> dict:
        started = time.time()
        log_file = self.root / "home" / ".opencode-mem" / "opencode-mem.log"
        marker = '"sessionID":"' + session_id + '"'
        spaced = '"sessionID": "' + session_id + '"'
        while time.time() - started < timeout:
            if log_file.exists():
                txt = log_file.read_text(encoding="utf-8", errors="replace")
                for line in txt.splitlines():
                    if (marker in line or spaced in line) and "Auto-capture memory persisted" in line:
                        return {"waited_ms": int((time.time() - started) * 1000), "signal": "persisted"}
                    if (marker in line or spaced in line) and "Auto-capture skipped" in line:
                        return {"waited_ms": int((time.time() - started) * 1000), "signal": "skipped"}
            time.sleep(0.5)
        return {"waited_ms": int((time.time() - started) * 1000), "signal": "timeout"}


class DejaVuAdapter(Adapter):
    name = "deja-vu"

    def prepare(self) -> None:
        home = self.root / "home"
        env = dict(self.env)
        env["HOME"] = str(home)
        env["XDG_CONFIG_HOME"] = str(home / ".config")
        env["XDG_DATA_HOME"] = str(home / ".local" / "share")
        env["XDG_STATE_HOME"] = str(home / ".local" / "state")
        env["XDG_CACHE_HOME"] = str(home / ".cache")
        self.env = env
        (home / ".local" / "share" / "opencode").mkdir(parents=True, exist_ok=True)
        copy_auth(home / ".local" / "share")
        prepare_workspace(self.workdir)
        # Copy only the static wiring from the validated install (no old session DB/cache/index).
        if DEJA_DL is None or not DEJA_DL.exists():
            raise RuntimeError("deja-vu adapter needs DEJA_DL pointing at a `deja install opencode-auto` directory")
        template_home = DEJA_DL / "home"
        for rel in (".config", ".agents"):
            src = template_home / rel
            if src.exists():
                shutil.copytree(src, home / rel, dirs_exist_ok=True)
        old_home = str(template_home)
        new_home = str(home)
        for p in home.rglob("*"):
            if not p.is_file():
                continue
            try:
                text = p.read_text(encoding="utf-8")
            except Exception:
                continue
            if old_home in text:
                p.write_text(text.replace(old_home, new_home), encoding="utf-8")
        deja_bin = DEJA_DL / "bin" / "deja"
        write_opencode_config(home / ".config", [], mcp={
            "deja": {"command": [str(deja_bin), "mcp"], "type": "local"}
        })
        self.home = home

    def wait_capture(self, session_id: str, timeout: float = 20.0) -> dict:
        time.sleep(2.0)
        return {"waited_ms": 2000, "signal": "sleep"}


def make_adapter(system: str, root: Path, port: int) -> Adapter:
    env = base_env(root)
    if system == "cortex":
        return CortexAdapter(root, port, env)
    if system == "opencode-mem":
        return OpenCodeMemAdapter(root, port, env)
    if system == "deja-vu":
        return DejaVuAdapter(root, port, env)
    raise ValueError(f"unknown system: {system}")


def run_system(system: str, port: int, run_root: Path, seeds: list[dict], questions: list[dict],
               concurrency: int, results_dir: Path, timeout: int = 240) -> dict:
    root = run_root / system
    root.mkdir(parents=True, exist_ok=True)
    adapter = make_adapter(system, root, port)
    started = time.time()
    result: dict = {
        "system": system, "model": MODEL, "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "seeds": [], "questions": [],
    }
    try:
        adapter.prepare()
        adapter.start()
        log(f"{system}: server ready on {port}")
        for seed in seeds:
            raw = root / "logs" / f"seed-{seed['id']}.json"
            staged = seed["id"] == "s07"
            if staged:
                install_research_files(adapter.workdir)
            try:
                out = run_opencode(adapter.env2, port, adapter.workdir, seed["prompt"],
                                   f"seed-{seed['id']}", raw, timeout=timeout)
            finally:
                if staged:
                    remove_research_files(adapter.workdir)
            cap = adapter.wait_capture(out.get("sessionID") or "", timeout=70.0) if out.get("exit_code") == 0 else {"signal": "error"}
            result["seeds"].append({
                "id": seed["id"], "sessionID": out.get("sessionID"), "exit_code": out.get("exit_code"),
                "elapsed_ms": out.get("elapsed_ms"), "capture": cap,
                "tools_used": [t.get("tool") for t in out.get("tools", [])],
                "final_text": out.get("final_text", "")[:500],
            })
            log(f"{system}: seed {seed['id']} exit={out.get('exit_code')} elapsed={out.get('elapsed_ms')}ms capture={cap.get('signal')} wait={cap.get('waited_ms')}ms")
        remove_research_files(adapter.workdir)

        def probe(q: dict) -> dict:
            raw = root / "logs" / f"q-{q['id']}.json"
            try:
                out = run_opencode(adapter.env2, port, adapter.workdir, q["q"] + PROBE_SUFFIX,
                                   f"q-{q['id']}", raw, timeout=timeout)
            except subprocess.TimeoutExpired:
                return {"id": q["id"], "ability": q["ability"], "pass": False, "reasons": ["timeout"],
                        "answer": "", "elapsed_ms": timeout * 1000, "tools_used": []}
            text = out.get("final_text", "")
            ok, reasons = score_answer(q, text)
            return {
                "id": q["id"], "ability": q["ability"], "q": q["q"], "pass": ok, "reasons": reasons,
                "answer": text, "exit_code": out.get("exit_code"), "elapsed_ms": out.get("elapsed_ms"),
                "sessionID": out.get("sessionID"),
                "tools_used": [t.get("tool") for t in out.get("tools", [])],
                "errors": len(out.get("errors", [])),
            }

        log(f"{system}: seeds done, probing {len(questions)} questions with concurrency={concurrency}")
        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as ex:
            futures = [ex.submit(probe, q) for q in questions]
            for fut in concurrent.futures.as_completed(futures):
                item = fut.result()
                result["questions"].append(item)
                log(f"{system}: {item['id']} {'PASS' if item['pass'] else 'FAIL'} {item.get('elapsed_ms')}ms")
        result["questions"].sort(key=lambda x: x["id"])
    except Exception as e:  # keep partial results and report the error
        result["error"] = f"{type(e).__name__}: {e}"
        log(f"{system}: ERROR {result['error']}")
    finally:
        adapter.stop()
        adapter.cleanup()
    result["total_seconds"] = round(time.time() - started, 1)
    questions_done = result["questions"]
    result["score"] = {
        "passed": sum(1 for x in questions_done if x.get("pass")),
        "total": len(questions_done),
        "by_ability": {},
        "avg_latency_ms": int(sum(x.get("elapsed_ms") or 0 for x in questions_done) / len(questions_done)) if questions_done else 0,
    }
    abilities = sorted({q["ability"] for q in questions})
    for ab in abilities:
        rows = [x for x in questions_done if x["ability"] == ab]
        result["score"]["by_ability"][ab] = {"passed": sum(1 for x in rows if x["pass"]), "total": len(rows)}
    results_dir.mkdir(parents=True, exist_ok=True)
    (results_dir / f"{system}.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"{system}: done score {result['score']['passed']}/{result['score']['total']} in {result['total_seconds']}s")
    return result


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--systems", default="cortex,opencode-mem,deja-vu")
    ap.add_argument("--seeds", default="all")
    ap.add_argument("--questions", default="all")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--out", default=str(BENCH / "results"))
    ap.add_argument("--run-root", default="")
    ap.add_argument("--port-base", type=int, default=45500)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    seeds = json.loads((BANK / "seed_sessions.json").read_text(encoding="utf-8"))
    questions = json.loads((BANK / "questions.json").read_text(encoding="utf-8"))
    if args.seeds != "all":
        want = set(args.seeds.split(","))
        seeds = [s for s in seeds if s["id"] in want]
    if args.questions != "all":
        want = set(args.questions.split(","))
        questions = [q for q in questions if q["id"] in want]
    systems = [s.strip() for s in args.systems.split(",") if s.strip()]

    run_root = Path(args.run_root) if args.run_root else Path(tempfile.mkdtemp(prefix="cortex-bench-"))
    run_root.mkdir(parents=True, exist_ok=True)
    log(f"run root: {run_root}; systems={systems}; seeds={len(seeds)} questions={len(questions)}")
    results_dir = Path(args.out).resolve()

    threads = []
    thread_results: dict[str, dict] = {}
    lock = threading.Lock()

    def target(system: str, port: int) -> None:
        res = run_system(system, port, run_root, seeds, questions, args.concurrency, results_dir, args.timeout)
        with lock:
            thread_results[system] = res

    for i, system in enumerate(systems):
        t = threading.Thread(target=target, args=(system, args.port_base + i), daemon=False)
        t.start()
        threads.append(t)
    for t in threads:
        t.join()

    for system in systems:
        res = thread_results.get(system, {})
        sc = res.get("score")
        if sc:
            log(f"SUMMARY {system}: {sc['passed']}/{sc['total']} avg={sc['avg_latency_ms']}ms by={sc['by_ability']}")
        elif res.get("error"):
            log(f"SUMMARY {system}: ERROR {res['error']}")
    if not args.keep:
        # Keep store/DB for inspection only when --keep is given.
        shutil.rmtree(run_root, ignore_errors=True)
    else:
        log(f"kept run root: {run_root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
