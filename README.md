# Keiko Benchmark (`keiko-bench`)

本仓库提供独立于 Keiko 主仓的 **Harbor** 能力打榜与评测底座，默认面向 **Terminal-Bench 4.1（66 题）** 与 **DeepSeek V4.1 Flash**。全部模型地址、协议、模型 ID、思考开关、数据集与并发数均通过环境变量配置，以黑盒方式评测任意版本的 Keiko Linux 服务包，便于跨版本回归对比与榜单归档。

---

## 一、目录结构与职责

| 路径 | 职责 |
| :--- | :--- |
| `harbor/.env.example` | 全变量配置模板（复制为 `harbor/.env` 使用，已纳入 `.gitignore`） |
| `harbor/keiko-headless.mjs` | 容器内无头执行器（零外部依赖，用服务包内置 Node 24 起停 Gateway、注入模型、以 `full` 模式跑完 Run、自动答复 `waiting_input` 并导出 Trace/Token） |
| `harbor/keiko_agent.py` | Harbor `BaseInstalledAgent` 适配器（检测 glibc/架构、投递指定 `linux-x64/arm64` 服务包、执行任务并回填 `AgentContext`） |
| `harbor/pyproject.toml` | Python 适配器包清单（支持 `uv` 可编辑安装或 `PYTHONPATH` 加载） |
| `harbor/run.sh` | 统一跑分入口（`smoke` / `sample` / `full` / `prepull` / `watch` / `summarize`，自动固化 `manifest.json` 并在跑完后汇总报告） |
| `harbor/prepull.mjs` | 预拉取已缓存题目的 Docker 镜像（调用原生 `docker pull` 显示分层进度条与网速，支持 `--list` 查看镜像状态） |
| `harbor/watch.mjs` | 实时进度看板（展示活跃 `docker` 子进程、每题所处阶段、模型轮次、正在执行的工具与最新事件流） |
| `harbor/summarize.mjs` | 汇总 Harbor `result.json` 与 Keiko `keiko-result.json`，输出总通过率、Pass^k、Prompt Cache 命中率、TTFT/TPS、工具失败率及 4 类失败归因 |
| `promptfoo/` | Promptfoo 轻量快速回归与 Web UI 并排对比套件（复用 `harbor/keiko-headless.mjs` 与 `harbor/.env`，详见 [promptfoo/README.md](./promptfoo/README.md)） |
| `reports/` | 轻量化版本评测报告归档目录（可选择性提交 `manifest.json` / `summary.json` / `report.md`） |
| `runs/` | 原始跑分产物输出目录（默认忽略，不提交到 Git） |

---

## 二、Ubuntu Linux 宿主机准备（首次搭建）

建议配置：**Ubuntu 22.04 / 24.04 x86_64，8–16 核 CPU，16–32GB 内存，100GB+ 可用 SSD**。

### 1. 安装 Docker Engine 与 Docker Compose V2（>= 2.23.1）

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
newgrp docker

# 校验 Docker 与 Compose V2 免 sudo 可用
docker run --rm hello-world
docker compose version
```

> 题目镜像无需手动拉取或构建，`harbor run` 会自动拉取预构建镜像或按任务 `Dockerfile` 现场构建。若机器在国内，请提前为 Docker Daemon 配置代理或镜像加速。

### 2. 安装 `uv` 与 Harbor CLI

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
source "$HOME/.local/bin/env"

# 安装 Harbor，并将本仓库适配器以可编辑方式注入其环境（推荐）
uv tool install harbor --with-editable "$PWD/harbor"
harbor --version
```

> 若使用独立安装的 `harbor`（未加 `--with-editable`），`harbor/run.sh` 也会自动设置 `PYTHONPATH=harbor` 兜底。宿主机另需安装 `node`（用于生成 `manifest.json` 与汇总报告）。

### 3. 准备被测 Keiko `linux-x64` 完整服务包（二选一）

- **方式 A（独立打榜 / 多版本横评，推荐）**：直接准备已构建或从发布渠道下载的 `keiko-<version>-linux-x64.tar.gz`，在 `harbor/.env` 中配置 `KEIKO_BENCH_BUNDLE`（或命令行传 `--bundle <path>`）。无需拉取主仓源码。
- **方式 B（本地源码调优）**：在本地 Keiko 主仓（需 Node.js `>= 24.18.0` 与 `pnpm@11.10.0`）执行：
  ```bash
  cd /path/to/keiko
  pnpm install --frozen-lockfile
  pnpm build --target linux-x64
  ```
  然后在 `harbor/.env` 中设置 `KEIKO_REPO=/path/to/keiko`（或命令行传 `--keiko-repo /path/to/keiko`），`harbor/run.sh` 会自动定位 `release/linux-x64/` 下的最新服务包并在 `manifest.json` 中记录主仓 Commit。

### 4. 配置环境变量

```bash
cp harbor/.env.example harbor/.env
# 编辑 harbor/.env，填入 KEIKO_BENCH_API_KEY 以及 KEIKO_BENCH_BUNDLE 或 KEIKO_REPO
```

---

## 三、L0 → L3 标准跑分流程

### L0：单题冒烟（必跑，验证链路与 DeepSeek 协议）

```bash
bash harbor/run.sh smoke
# 指定服务包与题目：
bash harbor/run.sh smoke --bundle /path/to/keiko-0.2.23-linux-x64.tar.gz --task <task-name>
```

重点确认：
1. 容器内服务包解压与内置 Node 24 运行正常（无 glibc 报错）；
2. DeepSeek V4.1 Flash 在「开启思考 + 多轮工具调用」下**不触发 `400 reasoning_content` 错误**；
   - 如果 `openai-chat-completions` 协议遇到思考回传报错，可在 `harbor/.env` 中切换为 Anthropic 兼容协议再冒烟：
     ```env
     KEIKO_BENCH_API=anthropic-messages
     KEIKO_BENCH_BASE_URL=https://api.deepseek.com/anthropic
     KEIKO_BENCH_THINKING_MODE=budget
     ```
3. `runs/<run-id>/report.md` 正常生成，包含 Token、Prompt Cache 命中率与 Verifier 分数。

### L1：小样本并发压测（5 题）

```bash
bash harbor/run.sh sample --n-tasks 5
```

重点观察并发下宿主机内存/磁盘占用、`waiting_input` 自动应答、以及是否存在异常超时或协议错误。

### L2 / L3：全量 66 题跑分与正式打榜

全量跑分默认校验 `keiko-bench`（以及联动 `KEIKO_REPO` 时主仓）的 Git 工作区干净，确保每次分数可追溯到精确版本（临时调试可加 `--allow-dirty`）：

```bash
# L2 全量摸底（66 题 × 1 次）
KEIKO_BENCH_ATTEMPTS=1 bash harbor/run.sh full

# L3 正式打榜（66 题 × 3 次，带标准误与 Pass^3）
KEIKO_BENCH_ATTEMPTS=3 KEIKO_BENCH_CONCURRENCY=4 bash harbor/run.sh full
```

### 实时进度看板 & 预拉取镜像（带原生进度条）

Harbor 跑分默认只显示总进度条，可以在另一个终端打开实时看板查看当前是在拉镜像/构建，还是 Keiko 正在执行第几轮工具调用：

```bash
# 实时追踪最新一次运行（默认每 2 秒刷新，支持 --once 输出单次快照）
bash harbor/run.sh watch

# 查看已缓存题目对应的 Docker 镜像状态（CACHED / NEED_PULL / BUILD_ONLY）
bash harbor/run.sh prepull --list

# 预先拉取题目镜像（显示 Docker 原生分层进度条与网速；拉完再跑 Harbor 启动极快）
bash harbor/run.sh prepull --n-tasks 5
bash harbor/run.sh prepull --task vllm
```

### 事后重新汇总历史跑分

```bash
bash harbor/run.sh summarize runs/<run-id>
```

---

## 四、切换其他模型、中转网关或公开榜

无需改任何代码，直接覆盖环境变量即可：

```bash
# 示例 1：关闭思考做消融对比
KEIKO_BENCH_THINKING=off bash harbor/run.sh sample

# 示例 2：切到中转网关与自定义模型 ID
KEIKO_BENCH_BASE_URL=https://your-gateway.example.com/v1 \
KEIKO_BENCH_MODEL_ID=deepseek/deepseek-v4.1-flash-1017 \
bash harbor/run.sh smoke

# 示例 3：复用同一套适配器跑 Terminal-Bench 2.0 或 SWE-bench Verified
KEIKO_BENCH_DATASET=terminal-bench@2.0 bash harbor/run.sh full

# 示例 4：对比两个 Keiko 版本
bash harbor/run.sh full --bundle /data/bundles/keiko-0.2.23-linux-x64.tar.gz
bash harbor/run.sh full --bundle /data/bundles/keiko-0.3.0-alpha.1-linux-x64.tar.gz
```

---

## 五、产物管理约定

- `runs/` 下的原始产物（Harbor `jobs/`、容器事件流 `keiko-events.jsonl`、完整 `keiko-traces.json`）已全部纳入 `.gitignore`，**不提交到 Git**。
- 每次运行会自动生成：
  - `manifest.json`：不含密钥的完整实验元信息（区分 `keikoVersion`/`keikoCommit`/`bundleSha256` 与 `benchCommit`、模型/协议/Thinking 参数、宿主机环境）；
  - `summary.json`：机器可读的指标汇总（便于跨版本对比）；
  - `report.md`：包含总通过率、4 类失败归因（`infra_error` / `harness_or_protocol_error` / `timeout_or_loop` / `task_failed`）、Token/Cache/TTFT 与逐题明细的审阅报告。
- 正式版本的轻量成绩单可复制至 `reports/<version-or-run-id>/` 并提交归档。
