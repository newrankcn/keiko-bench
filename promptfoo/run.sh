#!/usr/bin/env bash
set -euo pipefail

PROMPTFOO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="$(cd "$PROMPTFOO_DIR/.." && pwd)"
ENV_FILE="$BENCH_ROOT/harbor/.env"

usage() {
  cat <<'EOF'
Keiko Promptfoo Fast Evaluation Runner

Usage:
  bash promptfoo/run.sh eval [-- <extra promptfoo eval args>]
  bash promptfoo/run.sh view [--port <port>]

Notes:
  - 自动复用 harbor/.env 中的 KEIKO_BENCH_API_KEY / KEIKO_BENCH_BASE_URL / KEIKO_BENCH_MODEL_ID / KEIKO_BENCH_BUNDLE。
  - 若宿主机没有全局安装 promptfoo，将自动通过 `npx -y promptfoo@latest` 执行。
EOF
}

# 加载 harbor/.env 中的默认值，但不覆盖当前 shell 已显式导出的变量。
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

run_promptfoo() {
  if command -v promptfoo >/dev/null 2>&1; then
    promptfoo "$@"
  else
    npx -y promptfoo@latest "$@"
  fi
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

CMD="$1"
shift

if [[ "$CMD" == "-h" || "$CMD" == "--help" ]]; then
  usage
  exit 0
fi

load_dotenv_defaults "$ENV_FILE"
export PROMPTFOO_DISABLE_TELEMETRY="${PROMPTFOO_DISABLE_TELEMETRY:-1}"

if [[ "$CMD" == "view" ]]; then
  cd "$PROMPTFOO_DIR"
  exec bash -c 'if command -v promptfoo >/dev/null 2>&1; then exec promptfoo view "$@"; else exec npx -y promptfoo@latest view "$@"; fi' -- "$@"
fi

if [[ "$CMD" != "eval" ]]; then
  echo "[keiko-bench] Unknown command: $CMD" >&2
  usage
  exit 1
fi

if [[ -z "${KEIKO_BENCH_API_KEY:-}" ]]; then
  echo "[keiko-bench] Error: KEIKO_BENCH_API_KEY 未设置（请在 harbor/.env 或环境变量中配置）。" >&2
  exit 1
fi

EXTRA_ARGS=()
if [[ $# -gt 0 && "$1" == "--" ]]; then
  shift
fi
EXTRA_ARGS=("$@")

mkdir -p "$PROMPTFOO_DIR/output"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_JSON="$PROMPTFOO_DIR/output/${TIMESTAMP}.json"

echo "[keiko-bench] Promptfoo config : $PROMPTFOO_DIR/promptfooconfig.yaml"
echo "[keiko-bench] Model            : ${KEIKO_BENCH_MODEL_ID:-deepseek-flash} (${KEIKO_BENCH_API:-openai-chat-completions})"
echo "[keiko-bench] Output JSON      : $OUT_JSON"

cd "$PROMPTFOO_DIR"
run_promptfoo eval \
  -c "$PROMPTFOO_DIR/promptfooconfig.yaml" \
  -o "$OUT_JSON" \
  "${EXTRA_ARGS[@]}"

echo ""
echo "[keiko-bench] Done! 运行 'bash promptfoo/run.sh view' 打开 Web UI 查看并排对比结果。"
