# Keiko Promptfoo 快速评测套件

本目录使用 **Promptfoo** 驱动真实的 Keiko Gateway（复用 `../harbor/keiko-headless.mjs`），用于**日常快速回归、模型与思考档位横向对比、以及可视化审阅（Web UI）**，无需拉取数 GB 的 Docker 题目镜像，全套 3 个样例约 1–3 分钟跑完。

## 1. 前置条件

- 宿主机已有 `node`（v20+）与 `npx`；
- 已配置 `harbor/.env`（至少含 `KEIKO_BENCH_API_KEY` 以及 `KEIKO_BENCH_BUNDLE` 或 `KEIKO_REPO` / `KEIKO_ROOT`）。

## 2. 运行评测与查看 Web UI

```bash
# 运行全部样例（默认并排对比 thinking=high 与 thinking=max）
bash promptfoo/run.sh eval

# 只跑单条用例（按描述正则过滤）
bash promptfoo/run.sh eval -- --filter-description "bugfix-js"

# 打开 Promptfoo 本地 Web UI 查看并排对比表（得分、耗时、Token、轮次、工具统计、测试输出）
bash promptfoo/run.sh view
```

> 若在远端 Ubuntu 服务器运行 `view`，默认端口 `15500`，可通过 SSH 端口转发在本机浏览器打开：
> `ssh -L 15500:127.0.0.1:15500 javed@<服务器IP>`，然后访问 `http://127.0.0.1:15500`。

## 3. 扩展方式

- **对比两个 Keiko 版本**：在 `promptfoo/promptfooconfig.yaml` 的 `providers` 中分别配置不同的 `config.bundlePath`（如 `0.2.23` vs `0.3.0-alpha.1`）；
- **对比不同模型或协议**：在 `providers` 中覆盖 `config.modelId`、`config.api`、`config.baseUrl`；
- **新增业务回归用例**：在 `promptfoo/fixtures/<case>/` 放置初始文件，并在 `promptfooconfig.yaml` 的 `tests` 中追加指令与确定性 `verifyCmd`。
