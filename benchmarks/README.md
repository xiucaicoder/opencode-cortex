# OpenCode 本地记忆插件横向评测

本目录保存一套可在本地复现的**中文编码 Agent 记忆题库**、隔离运行器与评测结果，用于比较不同开源记忆项目在真实 OpenCode 会话中的表现（自动沉淀 → 跨会话召回 → 知识更新 → 原文展开）。

完整报告见 [REPORT.md](./REPORT.md)。

## 目录

| 路径 | 内容 |
| --- | --- |
| `bank/seed_sessions.json` | 16 个教学会话（聊天中陈述接口契约、业务规则、更正、调研任务、长文档、时间点、传闻与闲聊） |
| `bank/questions.json` | 65 道跨会话探测题：`IE / MR / KU / AB / TR / RS / DOC / PREF` 8 类 |
| `bank/workspace/` | 合成项目工作区模板；`docs/router` 与 `src/routes` 仅在 `s07` 调研会话期间出现，会话结束即移除 |
| `runner/run_bench.py` | 隔离环境运行器：每套系统独立 XDG/HOME、独立存储、独立端口，多系统并行 + 单系统内并发探测 |
| `runner/report.py` | 读取 `results/*.json` 生成汇总表 |
| `results/*.json` | 每套系统逐题回答、判定、耗时、种子捕获信号 |
| `REPORT.md` | 评测方法、结果、按能力拆解、失败案例与局限 |

## 题库设计

没有现成的中文编码 Agent 记忆题库可直接复用，因此本题库参考了公开基准的题型分类：

- **LongMemEval**（ICLR 2025，MIT，500 题，[GitHub](https://github.com/xiaowu0162/LongMemEval)，[HF dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)）的五类长期记忆能力：信息抽取、多会话推理、知识更新、时间推理、拒答（Abstention）。
- **LoCoMo** 等长对话记忆基准的多会话设定。

在此基础上改为中文、编码/业务开发场景的合成项目 `mock-mall`，并增加编码 Agent 特有的三类：

| 类别 | 数量 | 考察点 |
| --- | --- | --- |
| `IE` 信息抽取 | 18 | 单条接口路径、请求头、字段、错误码、规则、偏好 |
| `MR` 多会话推理 | 11 | 跨会话组合多个事实，或从长文档多节提取并答对 |
| `KU` 知识更新 | 6 | 后续会话更正的规则，须返回最新值而非旧值 |
| `AB` 拒答 | 10 | 从未讨论或仅传闻未定的信息，须承认不知道而不是编造 |
| `TR` 时间推理 | 3 | 评审/切换日期与间隔 |
| `RS` 工具调研 | 6 | 主模型现场读文档与代码后，后台自动沉淀调研结论 |
| `DOC` 长文档 | 8 | 长文档粘贴后的细节召回 |
| `PREF` 偏好 | 3 | 包管理器、格式要求、提交语言 |

判分：对最终回答做 NFKC + 小写归一化后正则匹配；每题定义 `expect`（全部命中）、`expect_any`（任一命中）、`reject`（任一命中即失败）。种子会话按 `s01 → s16` 顺序执行，之后移除调研文档，再以**全新会话**逐题探测。探测提示词统一附加“若记忆中没有依据请直接说不知道，不要编造”。

## 被测系统

| 系统 | 版本/来源 | 接入方式 | 备注 |
| --- | --- | --- | --- |
| `cortex` | 本仓库 `fa03bcb` | OpenCode 插件（本地 `dist/plugin.js`） | 默认配置：后台 idle 3s 单次提取、工具可手动写入、本地 BGE 离线向量、库内原文快照 |
| `opencode-mem` | `3.3.1`（[tickernelz/opencode-mem](https://github.com/tickernelz/opencode-mem)） | OpenCode 插件 `plugins: ["opencode-mem@3"]` | `autoCaptureIdleDelayMs: 3000`，捕获/结构化为 `opencode-go/deepseek-v4.1-flash`；因题库为中文，按其文档将嵌入模型设为 `Xenova/bge-m3`（默认 nomic 对纯中文检索表现较弱） |
| `deja-vu` | `0.27.0`（[vshulcz/deja-vu](https://github.com/vshulcz/deja-vu)） | `deja install opencode-auto`（OpenCode hook 注入 + MCP） | 零 LLM 调用，直接索引本机 OpenCode 会话日志 |

被测系统在同一台 macOS 机器、同一模型 `opencode-go/deepseek-v4.1-flash#high`、相同合成工作区和同一题库下运行；各自使用隔离的 XDG/HOME 目录与存储，互不污染。更多候选项目（如 31k star 的 agentmemory、LongMemEval 适配等）见 REPORT.md。

## 复现

```bash
bun run build   # 确保 dist/plugin.js 为当前版本
python3 benchmarks/runner/run_bench.py \
  --systems cortex,opencode-mem,deja-vu \
  --concurrency 4 --port-base 45700 --out benchmarks/results
python3 benchmarks/runner/report.py benchmarks/results
```

环境变量（均可选，按需设置）：
- `OPENCODE_BIN` 默认 `~/.opencode/bin/opencode`（需 v2.x）；`OPENCODE_AUTH_JSON` 默认 `~/.local/share/opencode/auth.json`（运行结束会删除隔离副本）。
- `BENCH_MODEL` / `BENCH_SMALL_MODEL` 默认 `opencode-go/deepseek-v4.1-flash#high` / `#low`。
- `CORTEX_MODEL_CACHE`、`OMEM_MODEL_CACHE`：预先下载好的 transformers.js 模型缓存目录；不设则首次运行联网下载。
- `DEJA_DL`：`deja install opencode-auto` 的安装目录（含 `bin/deja` 与 `home` wiring 模板），仅测 `deja-vu` 时需要。

## 局限

- 每题只跑一次，模型生成具有随机性；分数反映单次端到端体验而不是统计显著的能力上限。
- 正则判分偏向关键词准确性，不评估回答的完整性与易读性；不同表述可能误判（失败案例与原始回答均保存在 `results/*.json` 供人工复核）。
- 场景为合成合成业务，不含公司真实内网数据。
- 三种记忆架构差异很大（LLM 提取 vs 直接索引日志），评测的是“开箱即用体验”，不拆分各模块单点指标。
