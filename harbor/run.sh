#!/usr/bin/env bash
set -euo pipefail

HARBOR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="$(cd "$HARBOR_DIR/.." && pwd)"
ENV_FILE="$HARBOR_DIR/.env"

usage() {
  cat <<'EOF'
Keiko Harbor Benchmark Runner

Usage:
  bash harbor/run.sh smoke [--task <task-name>] [--bundle <path>] [--keiko-repo <dir>] [--allow-dirty] [-- <extra harbor args>]
  bash harbor/run.sh sample [--n-tasks <count>] [--bundle <path>] [--keiko-repo <dir>] [--allow-dirty] [-- <extra harbor args>]
  bash harbor/run.sh full [--bundle <path>] [--keiko-repo <dir>] [--allow-dirty] [-- <extra harbor args>]
  bash harbor/run.sh prepull [--list] [--task <substr>] [--n-tasks <count>] [--force] [--cache-dir <dir>]
  bash harbor/run.sh watch [run-dir] [--interval <sec>] [--once]
  bash harbor/run.sh summarize <run-dir> [--out-json <file>] [--out-md <file>]

Modes:
  smoke      L0 单题冒烟（并发 1，尝试 1；默认 --n-tasks 1，可用 --task 指定题目）
  sample     L1 小样本压测（默认 5 题，尝试 1，用于验证并发、缓存命中与超时边界）
  full       L2/L3 全量跑分（按 KEIKO_BENCH_CONCURRENCY / KEIKO_BENCH_ATTEMPTS 执行，默认要求 Git 工作区干净）
  prepull    预先拉取已缓存题目的 Docker 镜像（带原生分层下载进度条与网速，支持 --list 查看）
  watch      实时进度看板（查看当前 Docker 拉取/构建子进程、各题轮次/工具调用与最新日志）
  summarize  对已有跑分目录重新生成 summary.json 与 report.md

Config:
  先复制 harbor/.env.example 为 harbor/.env 并配置 KEIKO_BENCH_API_KEY。
  服务包来源二选一：
    1) KEIKO_BENCH_BUNDLE=/path/to/keiko-<version>-linux-x64.tar.gz（或 --bundle）
    2) KEIKO_REPO=/path/to/keiko（或 --keiko-repo），自动从 release/<target>/ 查找服务包
  命令行参数优先级 > shell 环境变量 > harbor/.env。
EOF
}

# 加载 .env 中的默认值，但不覆盖当前 shell 已显式导出的变量。
load_dotenv_defaults() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    local line="${raw_line%$'\r'}"
    [[ -z "${line//[[:space:]]/}" ]] && continue
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      # 去掉成对首尾引号
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      if [[ -z "${!key+x}" ]]; then
        export "$key=$val"
      fi
    fi
  done < "$file"
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "unknown"
  fi
}

# 按显式 KEIKO_BENCH_BUNDLE → KEIKO_REPO/release/<target> 顺序解析目标平台服务包。
resolve_bundle() {
  local arch target
  arch="$(uname -m)"
  if [[ "$arch" == "aarch64" || "$arch" == "arm64" ]]; then
    target="linux-arm64"
  else
    target="linux-x64"
  fi

  if [[ -n "${KEIKO_BENCH_BUNDLE:-}" ]]; then
    if [[ ! -f "$KEIKO_BENCH_BUNDLE" ]]; then
      echo "[keiko-bench] Error: KEIKO_BENCH_BUNDLE does not exist: $KEIKO_BENCH_BUNDLE" >&2
      exit 1
    fi
    echo "$(cd "$(dirname "$KEIKO_BENCH_BUNDLE")" && pwd)/$(basename "$KEIKO_BENCH_BUNDLE")"
    return 0
  fi

  if [[ -n "${KEIKO_REPO:-}" ]]; then
    if [[ ! -d "$KEIKO_REPO" ]]; then
      echo "[keiko-bench] Error: KEIKO_REPO directory does not exist: $KEIKO_REPO" >&2
      exit 1
    fi
    local repo_dir version="" latest=""
    repo_dir="$(cd "$KEIKO_REPO" && pwd)"
    if command -v node >/dev/null 2>&1 && [[ -f "$repo_dir/package.json" ]]; then
      version="$(node --input-type=module -e 'import fs from "node:fs"; console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version || "")' "$repo_dir/package.json" 2>/dev/null || true)"
    fi
    if [[ -n "$version" && -f "$repo_dir/release/$target/$version/keiko-$version-$target.tar.gz" ]]; then
      echo "$repo_dir/release/$target/$version/keiko-$version-$target.tar.gz"
      return 0
    fi
    if [[ -d "$repo_dir/release/$target" ]]; then
      latest="$(find "$repo_dir/release/$target" -maxdepth 2 -type f -name "keiko-*-$target.tar.gz" -print | sort | tail -n 1 || true)"
    fi
    if [[ -n "$latest" && -f "$latest" ]]; then
      echo "$latest"
      return 0
    fi
    echo "[keiko-bench] Error: 在 KEIKO_REPO ($repo_dir/release/$target) 中未找到服务包。" >&2
    echo "[keiko-bench] 请先在主仓执行: pnpm install --frozen-lockfile && pnpm build --target $target" >&2
    exit 1
  fi

  echo "[keiko-bench] Error: 未指定被测 Keiko 服务包。" >&2
  echo "[keiko-bench] 请通过 --bundle / KEIKO_BENCH_BUNDLE 指定 keiko-<version>-$target.tar.gz，" >&2
  echo "[keiko-bench] 或通过 --keiko-repo / KEIKO_REPO 指向已构建的本地 Keiko 源码仓库。" >&2
  exit 1
}

# 优先从服务包同目录 manifest.json、其次压缩包文件名、最后 KEIKO_REPO/package.json 提取 Keiko 版本号。
resolve_keiko_version() {
  local bundle_path="$1"
  local keiko_repo="${2:-}"
  node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";

const [bundlePath, keikoRepo] = process.argv.slice(1);
const manifestPath = path.join(path.dirname(bundlePath), "manifest.json");
if (fs.existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (typeof manifest.serviceVersion === "string" && manifest.serviceVersion.trim()) {
      console.log(manifest.serviceVersion.trim());
      process.exit(0);
    }
  } catch {}
}

const base = path.basename(bundlePath);
const match = base.match(/^keiko-(.+)-(?:linux|darwin|win32)-(?:x64|arm64)\.tar\.gz$/);
if (match) {
  console.log(match[1]);
  process.exit(0);
}

if (keikoRepo) {
  const pkgPath = path.join(keikoRepo, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        console.log(pkg.version.trim());
        process.exit(0);
      }
    } catch {}
  }
}

console.log("unknown");
' "$bundle_path" "$keiko_repo"
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

MODE="$1"
shift

if [[ "$MODE" == "-h" || "$MODE" == "--help" ]]; then
  usage
  exit 0
fi

if [[ "$MODE" == "summarize" ]]; then
  if [[ $# -lt 1 ]]; then
    echo "[keiko-bench] Usage: bash harbor/run.sh summarize <run-dir> [--out-json <file>] [--out-md <file>]" >&2
    exit 1
  fi
  exec node "$HARBOR_DIR/summarize.mjs" "$@"
fi

if [[ "$MODE" == "prepull" ]]; then
  load_dotenv_defaults "$ENV_FILE"
  exec node "$HARBOR_DIR/prepull.mjs" "$@"
fi

if [[ "$MODE" == "watch" ]]; then
  load_dotenv_defaults "$ENV_FILE"
  exec node "$HARBOR_DIR/watch.mjs" "$@"
fi

if [[ "$MODE" != "smoke" && "$MODE" != "sample" && "$MODE" != "full" ]]; then
  echo "[keiko-bench] Unknown mode: $MODE" >&2
  usage
  exit 1
fi

TASK_NAMES=()
SAMPLE_LIMIT="5"
ALLOW_DIRTY="false"
CLI_BUNDLE=""
CLI_KEIKO_REPO=""
EXTRA_HARBOR_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --task|--task-name|--include-task-name)
      TASK_NAMES+=("${2:-}")
      shift 2
      ;;
    --n-tasks|--limit)
      SAMPLE_LIMIT="${2:-}"
      shift 2
      ;;
    --bundle)
      CLI_BUNDLE="${2:-}"
      shift 2
      ;;
    --keiko-repo)
      CLI_KEIKO_REPO="${2:-}"
      shift 2
      ;;
    --allow-dirty)
      ALLOW_DIRTY="true"
      shift
      ;;
    --)
      shift
      EXTRA_HARBOR_ARGS+=("$@")
      break
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      EXTRA_HARBOR_ARGS+=("$1")
      shift
      ;;
  esac
done

load_dotenv_defaults "$ENV_FILE"

if [[ -n "$CLI_BUNDLE" ]]; then
  export KEIKO_BENCH_BUNDLE="$CLI_BUNDLE"
fi
if [[ -n "$CLI_KEIKO_REPO" ]]; then
  export KEIKO_REPO="$CLI_KEIKO_REPO"
fi

export KEIKO_BENCH_API="${KEIKO_BENCH_API:-openai-chat-completions}"
export KEIKO_BENCH_BASE_URL="${KEIKO_BENCH_BASE_URL:-https://api.deepseek.com}"
export KEIKO_BENCH_MODEL_ID="${KEIKO_BENCH_MODEL_ID:-deepseek-flash}"
export KEIKO_BENCH_THINKING="${KEIKO_BENCH_THINKING:-high}"
export KEIKO_BENCH_DATASET="${KEIKO_BENCH_DATASET:-terminal-bench/terminal-bench@4.1.0}"
export KEIKO_BENCH_ENV="${KEIKO_BENCH_ENV:-docker}"
export KEIKO_BENCH_CONCURRENCY="${KEIKO_BENCH_CONCURRENCY:-4}"
export KEIKO_BENCH_ATTEMPTS="${KEIKO_BENCH_ATTEMPTS:-1}"
export KEIKO_BENCH_RUNS_DIR="${KEIKO_BENCH_RUNS_DIR:-runs}"
# 自定义 keiko/* 模型无需拉取 LiteLLM 远程 GitHub 定价表，默认使用本地内置表避免启动超时。
export LITELLM_LOCAL_MODEL_COST_MAP="${LITELLM_LOCAL_MODEL_COST_MAP:-True}"

if [[ -z "${KEIKO_BENCH_API_KEY:-}" ]]; then
  echo "[keiko-bench] Error: KEIKO_BENCH_API_KEY 未设置。请在 harbor/.env 或环境变量中配置。" >&2
  exit 1
fi

if ! command -v harbor >/dev/null 2>&1; then
  echo "[keiko-bench] Error: 未检测到 harbor CLI。请先执行: uv tool install harbor --with-editable \"$HARBOR_DIR\"" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[keiko-bench] Error: 未检测到宿主机 node（用于写入 manifest 与汇总报告）。" >&2
  exit 1
fi

if [[ "$KEIKO_BENCH_ENV" == "docker" ]]; then
  if ! docker info >/dev/null 2>&1; then
    echo "[keiko-bench] Error: Docker Engine 不可用或当前用户无权限访问 Docker daemon。" >&2
    exit 1
  fi
fi

BUNDLE_PATH="$(resolve_bundle)"
export KEIKO_BENCH_BUNDLE="$BUNDLE_PATH"

# 1. 记录 keiko-bench 评测底座自身 Git 状态
BENCH_COMMIT="$(git -C "$BENCH_ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
BENCH_BRANCH="$(git -C "$BENCH_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
BENCH_STATUS="$(git -C "$BENCH_ROOT" status --porcelain --untracked-files=normal 2>/dev/null || true)"
BENCH_DIRTY="false"
if [[ -n "$BENCH_STATUS" ]]; then
  BENCH_DIRTY="true"
  if [[ "$MODE" == "full" && "$ALLOW_DIRTY" != "true" ]]; then
    echo "[keiko-bench] Error: 正式全量跑分要求 keiko-bench 工作区干净以保证可复现（如需跳过请加 --allow-dirty）。" >&2
    exit 1
  fi
  echo "[keiko-bench] Warning: keiko-bench working tree is dirty; manifest will record benchDirty=true." >&2
fi

# 2. 若通过 KEIKO_REPO 联动本地主仓，则记录被测主仓 Commit 与工作区状态
KEIKO_COMMIT=""
KEIKO_BRANCH=""
KEIKO_DIRTY="false"
KEIKO_REPO_RESOLVED=""
if [[ -n "${KEIKO_REPO:-}" && -d "$KEIKO_REPO" ]]; then
  KEIKO_REPO_RESOLVED="$(cd "$KEIKO_REPO" && pwd)"
  KEIKO_COMMIT="$(git -C "$KEIKO_REPO_RESOLVED" rev-parse --short=12 HEAD 2>/dev/null || true)"
  KEIKO_BRANCH="$(git -C "$KEIKO_REPO_RESOLVED" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  KEIKO_STATUS="$(git -C "$KEIKO_REPO_RESOLVED" status --porcelain --untracked-files=normal 2>/dev/null || true)"
  if [[ -n "$KEIKO_STATUS" ]]; then
    KEIKO_DIRTY="true"
    if [[ "$MODE" == "full" && "$ALLOW_DIRTY" != "true" && "$BUNDLE_PATH" == "$KEIKO_REPO_RESOLVED"/* ]]; then
      echo "[keiko-bench] Error: 正式全量跑分要求被测 KEIKO_REPO 工作区干净（如需跳过请加 --allow-dirty）。" >&2
      exit 1
    fi
    echo "[keiko-bench] Warning: KEIKO_REPO working tree is dirty; manifest will record keikoDirty=true." >&2
  fi
fi

if [[ "$KEIKO_BENCH_RUNS_DIR" = /* ]]; then
  RUNS_ROOT="$KEIKO_BENCH_RUNS_DIR"
else
  RUNS_ROOT="$BENCH_ROOT/$KEIKO_BENCH_RUNS_DIR"
fi

BUNDLE_SHA256="$(sha256_file "$BUNDLE_PATH")"
KEIKO_VERSION="$(resolve_keiko_version "$BUNDLE_PATH" "$KEIKO_REPO_RESOLVED")"
HARBOR_VERSION="$(harbor --version 2>/dev/null | head -n 1 || echo unknown)"
DOCKER_VERSION="$(docker --version 2>/dev/null | head -n 1 || echo unknown)"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SAFE_MODEL="${KEIKO_BENCH_MODEL_ID//[^A-Za-z0-9._-]/-}"
if [[ -n "$KEIKO_COMMIT" ]]; then
  TARGET_TAG="$KEIKO_COMMIT"
else
  TARGET_TAG="v${KEIKO_VERSION//[^A-Za-z0-9._-]/-}"
fi
RUN_ID="${TIMESTAMP}_${MODE}_${SAFE_MODEL}_${TARGET_TAG}"
RUN_DIR="$RUNS_ROOT/$RUN_ID"
JOBS_DIR="$RUN_DIR/jobs"
mkdir -p "$JOBS_DIR"

CONCURRENCY="$KEIKO_BENCH_CONCURRENCY"
ATTEMPTS="$KEIKO_BENCH_ATTEMPTS"
if [[ "$MODE" == "smoke" ]]; then
  CONCURRENCY="1"
  ATTEMPTS="1"
elif [[ "$MODE" == "sample" ]]; then
  ATTEMPTS="1"
fi

TASK_FILTER_JOINED=""
if [[ ${#TASK_NAMES[@]} -gt 0 ]]; then
  TASK_FILTER_JOINED="$(IFS=,; echo "${TASK_NAMES[*]}")"
fi

# 写入脱敏后的实验清单（不含任何 API Key），区分评测仓版本与被测 Keiko 版本。
node --input-type=module -e '
import fs from "node:fs";
const [
  outPath, runId, mode, dataset, envName, concurrency, attempts,
  keikoVersion, keikoBranch, keikoCommit, keikoDirty,
  benchBranch, benchCommit, benchDirty,
  bundlePath, bundleSha,
  api, baseUrl, modelId, thinking, harborVersion, dockerVersion, taskName, sampleLimit
] = process.argv.slice(1);
const manifest = {
  schemaVersion: 2,
  createdAt: new Date().toISOString(),
  runId,
  mode,
  dataset,
  env: envName,
  concurrency: Number(concurrency),
  attempts: Number(attempts),
  taskFilter: taskName || null,
  sampleLimit: mode === "sample" ? Number(sampleLimit) : mode === "smoke" && !taskName ? 1 : null,
  keikoVersion,
  keikoBranch: keikoBranch || null,
  keikoCommit: keikoCommit || null,
  keikoDirty: keikoCommit ? keikoDirty === "true" : null,
  benchBranch,
  benchCommit,
  benchDirty: benchDirty === "true",
  bundlePath,
  bundleSha256: bundleSha,
  api,
  baseUrl,
  modelId,
  thinking,
  host: {
    platform: process.platform,
    arch: process.arch,
    harborVersion,
    dockerVersion,
  },
};
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
' \
  "$RUN_DIR/manifest.json" \
  "$RUN_ID" "$MODE" "$KEIKO_BENCH_DATASET" "$KEIKO_BENCH_ENV" "$CONCURRENCY" "$ATTEMPTS" \
  "$KEIKO_VERSION" "$KEIKO_BRANCH" "$KEIKO_COMMIT" "$KEIKO_DIRTY" \
  "$BENCH_BRANCH" "$BENCH_COMMIT" "$BENCH_DIRTY" \
  "$BUNDLE_PATH" "$BUNDLE_SHA256" \
  "$KEIKO_BENCH_API" "$KEIKO_BENCH_BASE_URL" "$KEIKO_BENCH_MODEL_ID" "$KEIKO_BENCH_THINKING" \
  "$HARBOR_VERSION" "$DOCKER_VERSION" "$TASK_FILTER_JOINED" "$SAMPLE_LIMIT"

# 动态检测当前已安装 Harbor CLI 支持的自定义 Agent 与任务限制参数名，兼容不同小版本。
HARBOR_HELP="$(harbor run --help 2>&1 || true)"
AGENT_FLAG="--agent-import-path"
if ! grep -qE '(^|[[:space:]])--agent-import-path([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
  AGENT_FLAG="--agent"
fi

TASK_FLAG="--include-task-name"
if grep -qE '(^|[[:space:]])--include-task-name([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
  TASK_FLAG="--include-task-name"
elif grep -qE '(^|[[:space:]])--task-name([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
  TASK_FLAG="--task-name"
else
  TASK_FLAG="--task"
fi

HARBOR_CMD=(
  harbor run
  --dataset "$KEIKO_BENCH_DATASET"
  "$AGENT_FLAG" "keiko_agent:KeikoAgent"
  --model "keiko/$KEIKO_BENCH_MODEL_ID"
  --env "$KEIKO_BENCH_ENV"
  --n-concurrent "$CONCURRENCY"
  --n-attempts "$ATTEMPTS"
  --jobs-dir "$JOBS_DIR"
)

DATASET_NAMESPACE=""
if [[ "$KEIKO_BENCH_DATASET" == */* ]]; then
  DATASET_NAMESPACE="${KEIKO_BENCH_DATASET%%/*}"
fi

if [[ ${#TASK_NAMES[@]} -gt 0 ]]; then
  for task_item in "${TASK_NAMES[@]}"; do
    if [[ -n "$DATASET_NAMESPACE" && "$task_item" != */* && "$task_item" != *\** ]]; then
      task_item="$DATASET_NAMESPACE/$task_item"
    fi
    HARBOR_CMD+=("$TASK_FLAG" "$task_item")
  done
elif [[ "$MODE" == "smoke" ]]; then
  if grep -qE '(^|[[:space:]])--n-tasks([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
    HARBOR_CMD+=(--n-tasks 1)
  elif grep -qE '(^|[[:space:]])-l([[:space:],]|$)|(^|[[:space:]])--limit([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
    HARBOR_CMD+=(-l 1)
  fi
elif [[ "$MODE" == "sample" ]]; then
  if grep -qE '(^|[[:space:]])--n-tasks([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
    HARBOR_CMD+=(--n-tasks "$SAMPLE_LIMIT")
  elif grep -qE '(^|[[:space:]])-l([[:space:],]|$)|(^|[[:space:]])--limit([[:space:],=]|$)' <<<"$HARBOR_HELP"; then
    HARBOR_CMD+=(-l "$SAMPLE_LIMIT")
  fi
fi

if [[ ${#EXTRA_HARBOR_ARGS[@]} -gt 0 ]]; then
  HARBOR_CMD+=("${EXTRA_HARBOR_ARGS[@]}")
fi

echo "[keiko-bench] Run ID   : $RUN_ID"
echo "[keiko-bench] Mode     : $MODE | Dataset: $KEIKO_BENCH_DATASET"
echo "[keiko-bench] Keiko    : $KEIKO_VERSION${KEIKO_COMMIT:+ @ $KEIKO_COMMIT} | Bench: $BENCH_COMMIT"
echo "[keiko-bench] Model    : $KEIKO_BENCH_MODEL_ID | API: $KEIKO_BENCH_API | Thinking: $KEIKO_BENCH_THINKING"
echo "[keiko-bench] Bundle   : $BUNDLE_PATH"
echo "[keiko-bench] Output   : $RUN_DIR"
echo "[keiko-bench] Watch    : bash harbor/run.sh watch \"$RUN_DIR\""
echo "[keiko-bench] Command  : ${HARBOR_CMD[*]}"

export PYTHONPATH="$HARBOR_DIR${PYTHONPATH:+:$PYTHONPATH}"

HARBOR_EXIT=0
"${HARBOR_CMD[@]}" || HARBOR_EXIT=$?

echo "[keiko-bench] Generating summary report..."
node "$HARBOR_DIR/summarize.mjs" "$RUN_DIR" || true

exit "$HARBOR_EXIT"
