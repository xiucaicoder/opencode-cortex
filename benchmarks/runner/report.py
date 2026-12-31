#!/usr/bin/env python3
"""Summarize benchmarks/results/*.json into tables (markdown by default)."""
from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
ABILITIES = ["IE", "MR", "KU", "AB", "TR", "RS", "DOC", "PREF"]


def rescore(question: dict, answer: str) -> tuple[bool, list[str]]:
    text = unicodedata.normalize("NFKC", answer or "").lower()
    reasons = []
    for pattern in question.get("expect", []):
        if not re.search(pattern, text):
            reasons.append("missing:" + pattern)
    anyp = question.get("expect_any") or []
    if anyp and not any(re.search(x, text) for x in anyp):
        reasons.append("missing_any")
    for pattern in question.get("reject", []):
        if re.search(pattern, text):
            reasons.append("rejected:" + pattern)
    return (not reasons), reasons


def pct(a: int, b: int) -> str:
    return f"{a}/{b} ({round(100 * a / b, 1)}%)" if b else "0/0"


def main() -> int:
    results_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else BENCH / "results"
    files = sorted(p for p in results_dir.glob("*.json") if p.name != "report.json")
    bank = {q["id"]: q for q in json.loads((BENCH / "bank" / "questions.json").read_text(encoding="utf-8"))}
    systems = []
    for f in files:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"skip {f}: {exc}", file=sys.stderr)
            continue
        for row in data.get("questions", []):
            spec = bank.get(row.get("id"))
            if spec:
                ok, reasons = rescore(spec, row.get("answer", ""))
                row["pass"] = ok
                row["reasons"] = reasons
        rows = data.get("questions", [])
        if rows:
            by: dict[str, dict[str, int]] = {}
            for row in rows:
                b = by.setdefault(row["ability"], {"passed": 0, "total": 0})
                b["total"] += 1
                b["passed"] += 1 if row["pass"] else 0
            data["score"] = {
                "passed": sum(1 for r in rows if r["pass"]),
                "total": len(rows),
                "by_ability": by,
                "avg_latency_ms": int(sum(r.get("elapsed_ms") or 0 for r in rows) / len(rows)),
            }
        systems.append((f.stem, data))

    print("# Benchmark summary\n")
    print("## Overall\n")
    print("| System | Score | Avg latency | Seeds captured | Run seconds | Error |")
    print("| --- | --- | --- | --- | --- | --- |")
    for name, data in systems:
        sc = data.get("score", {})
        seeds = data.get("seeds", [])
        captured = sum(1 for s in seeds if s.get("capture", {}).get("signal") in ("finished", "persisted", "sleep"))
        print(f"| {name} | {pct(sc.get('passed', 0), sc.get('total', 0))} | {sc.get('avg_latency_ms', 0)} ms | "
              f"{captured}/{len(seeds)} | {data.get('total_seconds', 0)} | {data.get('error', '')} |")

    print("\n## By ability\n")
    header = "| Ability | " + " | ".join(name for name, _ in systems) + " |"
    print(header)
    print("| --- | " + " | ".join("---" for _ in systems) + " |")
    for ab in ABILITIES:
        cells = []
        for _, data in systems:
            row = data.get("score", {}).get("by_ability", {}).get(ab, {})
            cells.append(pct(row.get("passed", 0), row.get("total", 0)))
        print(f"| {ab} | " + " | ".join(cells) + " |")

    print("\n## Failed questions\n")
    for name, data in systems:
        failed = [q for q in data.get("questions", []) if not q.get("pass")]
        print(f"\n### {name} ({len(failed)} failed)\n")
        for q in failed:
            ans = " ".join((q.get("answer") or "").split())[:160]
            print(f"- `{q['id']}` [{q['ability']}] {','.join(q.get('reasons', []))} — {ans}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
