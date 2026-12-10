"""Harbor BaseInstalledAgent adapter for Keiko."""

from __future__ import annotations

import json
import os
import re
import shlex
import tarfile
import tempfile
from pathlib import Path
from typing import Any

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

HARBOR_DIR = Path(__file__).resolve().parent
HEADLESS_SCRIPT_LOCAL = HARBOR_DIR / "keiko-headless.mjs"

CONTAINER_KEIKO_ROOT = "/opt/keiko"
CONTAINER_BENCH_DIR = "/opt/keiko-bench"
CONTAINER_DATA_ROOT = "/opt/keiko-bench/data"
CONTAINER_HEADLESS_SCRIPT = "/opt/keiko-bench/keiko-headless.mjs"
CONTAINER_INPUT_FILE = "/opt/keiko-bench/run-input.json"
CONTAINER_LOGS_DIR = "/logs/agent"
CONTAINER_RESULT_FILE = f"{CONTAINER_LOGS_DIR}/keiko-result.json"
CONTAINER_INSTALL_DIAG_FILE = f"{CONTAINER_LOGS_DIR}/keiko-install.json"

_BUNDLE_VERSION_RE = re.compile(
    r"^keiko-(?P<version>.+)-(?:linux|darwin|win32)-(?:x64|arm64)\.tar\.gz$"
)


def _exec_return_code(result: Any) -> int:
    """兼容不同 Harbor 版本 ExecResult 的退出码属性名。"""
    for attr in ("return_code", "returncode", "exit_code"):
        value = getattr(result, attr, None)
        if isinstance(value, int):
            return value
    return 0


def _exec_output(result: Any) -> str:
    """提取容器命令合并输出，便于诊断与日志落盘。"""
    stdout = getattr(result, "stdout", "") or ""
    stderr = getattr(result, "stderr", "") or ""
    parts = [part.strip() for part in (stdout, stderr) if part and part.strip()]
    return "\n".join(parts)


def _parse_optional_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in ("true", "1", "yes"):
            return True
        if normalized in ("false", "0", "no"):
            return False
    return None


def _parse_optional_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    return int(value)


def _read_json_version(json_path: Path, field: str) -> str | None:
    if not json_path.is_file():
        return None
    try:
        value = json.loads(json_path.read_text(encoding="utf-8")).get(field)
        if isinstance(value, str) and value.strip():
            return value.strip()
    except (OSError, json.JSONDecodeError):
        pass
    return None


def _extract_version_from_bundle(bundle_path: Path) -> str | None:
    """按「同目录 manifest.json → 归档文件名 → 归档内 app/package.json」顺序解析 Keiko 版本。"""
    manifest_ver = _read_json_version(bundle_path.parent / "manifest.json", "serviceVersion")
    if manifest_ver:
        return manifest_ver

    match = _BUNDLE_VERSION_RE.match(bundle_path.name)
    if match:
        return match.group("version")

    if bundle_path.is_file():
        try:
            with tarfile.open(bundle_path, "r:gz") as archive:
                for member_name in ("app/package.json", "./app/package.json", "package.json"):
                    try:
                        member = archive.getmember(member_name)
                    except KeyError:
                        continue
                    extracted = archive.extractfile(member)
                    if extracted is None:
                        continue
                    data = json.loads(extracted.read().decode("utf-8"))
                    version = data.get("version")
                    if isinstance(version, str) and version.strip():
                        return version.strip()
        except (OSError, tarfile.TarError, json.JSONDecodeError, UnicodeDecodeError):
            pass
    return None


def _find_bundle_in_keiko_repo(keiko_repo: Path, target: str) -> Path | None:
    """从本地 Keiko 源码仓库的 release/<target>/ 目录定位服务包。"""
    release_target_dir = keiko_repo / "release" / target
    if not release_target_dir.is_dir():
        return None

    repo_version = _read_json_version(keiko_repo / "package.json", "version")
    if repo_version:
        exact = release_target_dir / repo_version / f"keiko-{repo_version}-{target}.tar.gz"
        if exact.is_file():
            return exact

    candidates = sorted(
        release_target_dir.glob(f"*/keiko-*-{target}.tar.gz"),
        key=lambda item: item.stat().st_mtime,
        reverse=True,
    )
    return candidates[0] if candidates else None


class KeikoAgent(BaseInstalledAgent):
    """通过 Keiko Linux 服务包与无头执行器在 Harbor 容器内黑盒评测 Keiko。"""

    def __init__(
        self,
        *args: Any,
        bundle_path: str | None = None,
        keiko_repo: str | None = None,
        api: str | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        model_id: str | None = None,
        thinking: str | None = None,
        thinking_mode: str | None = None,
        reasoning_summary: str | None = None,
        max_output_tokens: int | str | None = None,
        context_window: int | str | None = None,
        strict_tools: bool | str | None = None,
        prompt_cache_key_mode: str | None = None,
        run_timeout_sec: int | str | None = None,
        question_reply: str | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._kw_bundle_path = bundle_path
        self._kw_keiko_repo = keiko_repo
        self._kw_api = api
        self._kw_base_url = base_url
        self._kw_api_key = api_key
        self._kw_model_id = model_id
        self._kw_thinking = thinking
        self._kw_thinking_mode = thinking_mode
        self._kw_reasoning_summary = reasoning_summary
        self._kw_max_output_tokens = max_output_tokens
        self._kw_context_window = context_window
        self._kw_strict_tools = strict_tools
        self._kw_prompt_cache_key_mode = prompt_cache_key_mode
        self._kw_run_timeout_sec = run_timeout_sec
        self._kw_question_reply = question_reply
        self._resolved_bundle_path: Path | None = None
        self._context_populated = False

    @staticmethod
    def name() -> str:
        return "keiko"

    def _get_keiko_repo(self) -> Path | None:
        raw = self._kw_keiko_repo or os.environ.get("KEIKO_REPO")
        if not raw:
            return None
        return Path(raw).expanduser().resolve()

    def version(self) -> str | None:
        """返回被测 Keiko 服务包版本号（优先解析显式服务包，其次读取 KEIKO_REPO/package.json）。"""
        bundle_candidate = self._resolved_bundle_path
        if bundle_candidate is None:
            raw_bundle = self._kw_bundle_path or os.environ.get("KEIKO_BENCH_BUNDLE")
            if raw_bundle:
                bundle_candidate = Path(raw_bundle).expanduser().resolve()
        if bundle_candidate is not None:
            extracted = _extract_version_from_bundle(bundle_candidate)
            if extracted:
                return extracted

        keiko_repo = self._get_keiko_repo()
        if keiko_repo is not None:
            repo_ver = _read_json_version(keiko_repo / "package.json", "version")
            if repo_ver:
                return repo_ver
        return "0.0.0"

    def _resolve_bundle_path(self, target: str) -> Path:
        """按显式 KEIKO_BENCH_BUNDLE → KEIKO_REPO/release/<target> 顺序解析目标平台服务包。"""
        raw = self._kw_bundle_path or os.environ.get("KEIKO_BENCH_BUNDLE")
        if raw:
            candidate = Path(raw).expanduser().resolve()
            if not candidate.is_file():
                raise RuntimeError(
                    f"KEIKO_BUNDLE_NOT_FOUND: Configured bundle does not exist: {candidate}"
                )
            self._resolved_bundle_path = candidate
            return candidate

        keiko_repo = self._get_keiko_repo()
        if keiko_repo is not None:
            discovered = _find_bundle_in_keiko_repo(keiko_repo, target)
            if discovered is not None:
                self._resolved_bundle_path = discovered
                return discovered
            raise RuntimeError(
                f"KEIKO_BUNDLE_NOT_FOUND: No {target} service bundle found under "
                f"{keiko_repo / 'release' / target}. Run `pnpm build --target {target}` in KEIKO_REPO "
                "or set KEIKO_BENCH_BUNDLE."
            )

        raise RuntimeError(
            f"KEIKO_BUNDLE_NOT_FOUND: Neither KEIKO_BENCH_BUNDLE nor KEIKO_REPO is configured "
            f"(target={target}). Set KEIKO_BENCH_BUNDLE=/path/to/keiko-<version>-{target}.tar.gz "
            "or KEIKO_REPO=/path/to/keiko."
        )

    def _resolve_provider_config(self) -> dict[str, Any]:
        api = self._kw_api or os.environ.get("KEIKO_BENCH_API") or "openai-chat-completions"
        base_url = (
            self._kw_base_url
            or os.environ.get("KEIKO_BENCH_BASE_URL")
            or "https://api.deepseek.com"
        )
        api_key = self._kw_api_key or os.environ.get("KEIKO_BENCH_API_KEY") or ""
        if not api_key.strip():
            raise RuntimeError(
                "KEIKO_BENCH_API_KEY is required (set via environment, harbor/.env, or --ak api_key=...)."
            )

        harbor_model = getattr(self, "model_name", None) or ""
        fallback_model = harbor_model.split("/", 1)[-1] if harbor_model else "deepseek-flash"
        model_id = self._kw_model_id or os.environ.get("KEIKO_BENCH_MODEL_ID") or fallback_model

        thinking = self._kw_thinking or os.environ.get("KEIKO_BENCH_THINKING") or "high"
        thinking_mode = self._kw_thinking_mode or os.environ.get("KEIKO_BENCH_THINKING_MODE") or None
        reasoning_summary = (
            self._kw_reasoning_summary or os.environ.get("KEIKO_BENCH_REASONING_SUMMARY") or None
        )
        prompt_cache_key_mode = (
            self._kw_prompt_cache_key_mode
            or os.environ.get("KEIKO_BENCH_PROMPT_CACHE_KEY_MODE")
            or None
        )
        strict_tools = _parse_optional_bool(
            self._kw_strict_tools
            if self._kw_strict_tools is not None
            else os.environ.get("KEIKO_BENCH_STRICT_TOOLS")
        )
        max_output_tokens = (
            _parse_optional_int(
                self._kw_max_output_tokens
                if self._kw_max_output_tokens is not None
                else os.environ.get("KEIKO_BENCH_MAX_OUTPUT_TOKENS")
            )
            or 32768
        )
        context_window = _parse_optional_int(
            self._kw_context_window
            if self._kw_context_window is not None
            else os.environ.get("KEIKO_BENCH_CONTEXT_WINDOW")
        )

        provider: dict[str, Any] = {
            "api": api,
            "baseUrl": base_url,
            "apiKey": api_key,
            "modelId": model_id,
            "thinking": thinking,
            "maxOutputTokens": max_output_tokens,
        }
        if thinking_mode:
            provider["thinkingMode"] = thinking_mode
        if reasoning_summary:
            provider["reasoningSummary"] = reasoning_summary
        if prompt_cache_key_mode:
            provider["promptCacheKeyMode"] = prompt_cache_key_mode
        if strict_tools is not None:
            provider["strictTools"] = strict_tools
        if context_window is not None:
            provider["contextWindow"] = context_window
        return provider

    async def _write_install_diagnostic(
        self, environment: BaseEnvironment, payload: dict[str, Any]
    ) -> None:
        encoded = json.dumps(payload, ensure_ascii=False, indent=2)
        if getattr(self, "logs_dir", None):
            try:
                self.logs_dir.mkdir(parents=True, exist_ok=True)
                (self.logs_dir / "keiko-install.json").write_text(
                    f"{encoded}\n", encoding="utf-8"
                )
            except OSError:
                pass
        await self.exec_as_root(
            environment,
            command=(
                f"mkdir -p {shlex.quote(CONTAINER_LOGS_DIR)} && "
                f"printf '%s\\n' {shlex.quote(encoded)} > {shlex.quote(CONTAINER_INSTALL_DIAG_FILE)}"
            ),
        )

    async def install(self, environment: BaseEnvironment) -> None:
        """探测容器架构与 glibc 兼容性，并投递指定的 Keiko Linux 服务包。"""
        probe_cmd = (
            "set -e; "
            "ARCH=$(uname -m); "
            "LDD_OUT=$(ldd --version 2>&1 || true); "
            "if printf '%s' \"$LDD_OUT\" | grep -qi musl; then LIBC=musl; "
            "elif [ -e /lib64/ld-linux-x86-64.so.2 ] || [ -e /lib/x86_64-linux-gnu/libc.so.6 ] "
            "|| [ -e /lib/ld-linux-aarch64.so.1 ] || [ -e /lib/aarch64-linux-gnu/libc.so.6 ] "
            "|| printf '%s' \"$LDD_OUT\" | grep -qiE 'glibc|gnu libc'; then LIBC=glibc; "
            "else LIBC=unknown; fi; "
            "printf 'ARCH=%s\\nLIBC=%s\\n' \"$ARCH\" \"$LIBC\""
        )
        probe = await self.exec_as_root(environment, command=probe_cmd)
        probe_out = _exec_output(probe)
        arch = "x86_64"
        libc = "unknown"
        for line in probe_out.splitlines():
            if line.startswith("ARCH="):
                arch = line.split("=", 1)[1].strip()
            elif line.startswith("LIBC="):
                libc = line.split("=", 1)[1].strip()

        if libc == "musl":
            diag = {
                "ok": False,
                "code": "NON_GLIBC_CONTAINER",
                "arch": arch,
                "libc": libc,
                "error": "NON_GLIBC_CONTAINER: Keiko Linux service bundle requires glibc, but container uses musl (Alpine).",
            }
            await self._write_install_diagnostic(environment, diag)
            raise RuntimeError(diag["error"])

        target = "linux-arm64" if arch in ("aarch64", "arm64") else "linux-x64"
        bundle_path = self._resolve_bundle_path(target)
        if not HEADLESS_SCRIPT_LOCAL.is_file():
            raise RuntimeError(f"Missing headless runner script: {HEADLESS_SCRIPT_LOCAL}")

        prep = await self.exec_as_root(
            environment,
            command=(
                f"mkdir -p {shlex.quote(CONTAINER_KEIKO_ROOT)} "
                f"{shlex.quote(CONTAINER_DATA_ROOT)} "
                f"{shlex.quote(CONTAINER_LOGS_DIR)} && "
                f"chmod 0777 {shlex.quote(CONTAINER_BENCH_DIR)} "
                f"{shlex.quote(CONTAINER_DATA_ROOT)} "
                f"{shlex.quote(CONTAINER_LOGS_DIR)}"
            ),
        )
        if _exec_return_code(prep) != 0:
            raise RuntimeError(f"Failed to prepare container directories: {_exec_output(prep)}")

        remote_archive = "/tmp/keiko-service.tar.gz"
        await environment.upload_file(bundle_path, remote_archive)
        await environment.upload_file(HEADLESS_SCRIPT_LOCAL, CONTAINER_HEADLESS_SCRIPT)

        extract = await self.exec_as_root(
            environment,
            command=(
                f"rm -rf {shlex.quote(CONTAINER_KEIKO_ROOT)}/* && "
                f"tar -xzf {shlex.quote(remote_archive)} -C {shlex.quote(CONTAINER_KEIKO_ROOT)} && "
                f"rm -f {shlex.quote(remote_archive)} && "
                f"chmod -R a+rX {shlex.quote(CONTAINER_KEIKO_ROOT)} && "
                f"chmod a+r {shlex.quote(CONTAINER_HEADLESS_SCRIPT)}"
            ),
        )
        if _exec_return_code(extract) != 0:
            diag = {
                "ok": False,
                "code": "KEIKO_BUNDLE_EXTRACT_FAILED",
                "arch": arch,
                "libc": libc,
                "bundle": bundle_path.name,
                "error": f"KEIKO_BUNDLE_EXTRACT_FAILED: {_exec_output(extract)}",
            }
            await self._write_install_diagnostic(environment, diag)
            raise RuntimeError(diag["error"])

        verify = await self.exec_as_agent(
            environment,
            command=f"{shlex.quote(CONTAINER_KEIKO_ROOT + '/runtime/bin/node')} --version",
        )
        if _exec_return_code(verify) != 0:
            output = _exec_output(verify)
            code = "GLIBC_VERSION_MISMATCH" if "GLIBC_" in output else "KEIKO_NODE_VERIFY_FAILED"
            diag = {
                "ok": False,
                "code": code,
                "arch": arch,
                "libc": libc,
                "bundle": bundle_path.name,
                "error": f"{code}: Bundled Node 24 failed inside container: {output}",
            }
            await self._write_install_diagnostic(environment, diag)
            raise RuntimeError(diag["error"])

        await self._write_install_diagnostic(
            environment,
            {
                "ok": True,
                "code": "OK",
                "arch": arch,
                "libc": libc,
                "target": target,
                "bundle": bundle_path.name,
                "keikoVersion": _extract_version_from_bundle(bundle_path),
                "nodeVersion": _exec_output(verify),
            },
        )

    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        """在容器内通过无头执行器驱动 Keiko 完成单题，并将指标回填至 AgentContext。"""
        provider = self._resolve_provider_config()
        run_timeout_sec = (
            _parse_optional_int(
                self._kw_run_timeout_sec
                if self._kw_run_timeout_sec is not None
                else os.environ.get("KEIKO_BENCH_RUN_TIMEOUT_SEC")
            )
            or 0
        )
        question_reply = (
            self._kw_question_reply or os.environ.get("KEIKO_BENCH_QUESTION_REPLY") or None
        )

        # 兼容 `--ak skip_install=true`：若跳过 install 阶段，确保无头脚本与日志目录存在。
        await self.exec_as_root(
            environment,
            command=(
                f"mkdir -p {shlex.quote(CONTAINER_DATA_ROOT)} {shlex.quote(CONTAINER_LOGS_DIR)} && "
                f"chmod 0777 {shlex.quote(CONTAINER_BENCH_DIR)} "
                f"{shlex.quote(CONTAINER_DATA_ROOT)} "
                f"{shlex.quote(CONTAINER_LOGS_DIR)}"
            ),
        )
        await environment.upload_file(HEADLESS_SCRIPT_LOCAL, CONTAINER_HEADLESS_SCRIPT)

        input_payload: dict[str, Any] = {
            "instruction": instruction,
            "keikoRoot": CONTAINER_KEIKO_ROOT,
            "dataRoot": CONTAINER_DATA_ROOT,
            "logsDir": CONTAINER_LOGS_DIR,
            "runTimeoutSec": run_timeout_sec,
            "provider": provider,
        }
        if question_reply:
            input_payload["questionReply"] = question_reply

        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", suffix=".json", encoding="utf-8", delete=False
            ) as tmp:
                json.dump(input_payload, tmp, ensure_ascii=False)
                tmp_path = Path(tmp.name)
            await environment.upload_file(tmp_path, CONTAINER_INPUT_FILE)
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)

        await self.exec_as_root(
            environment,
            command=f"chmod 0644 {shlex.quote(CONTAINER_INPUT_FILE)} {shlex.quote(CONTAINER_HEADLESS_SCRIPT)}",
        )

        node_bin = f"{CONTAINER_KEIKO_ROOT}/runtime/bin/node"
        headless_log = f"{CONTAINER_LOGS_DIR}/keiko-headless.log"
        command = (
            f"{shlex.quote(node_bin)} {shlex.quote(CONTAINER_HEADLESS_SCRIPT)} "
            f"--input-file {shlex.quote(CONTAINER_INPUT_FILE)} "
            f"> {shlex.quote(headless_log)} 2>&1"
        )
        exec_result = await self.exec_as_agent(environment, command=command)
        return_code = _exec_return_code(exec_result)

        result_data = await self._load_keiko_result(environment)
        if result_data is not None:
            self._apply_result_to_context(result_data, context)

        # 退出码 0 表示 Run completed；2 表示 Run 已正常结算但为 failed/cancelled（仍允许 Verifier 判分）；
        # 其余退出码表示 Gateway 启动或无头执行器自身故障，上抛异常以便归类为 infra_error。
        if return_code not in (0, 2):
            detail = (
                (result_data or {}).get("runnerError")
                or _exec_output(exec_result)
                or f"keiko-headless exited with code {return_code}"
            )
            raise RuntimeError(f"Keiko headless runner failed (exit={return_code}): {detail}")

    def populate_context_post_run(self, *args: Any, **kwargs: Any) -> None:
        """兼容 Harbor 可能在 run() 后再次调用的钩子，幂等回填 Token 与元数据。"""
        context = kwargs.get("context")
        if context is None:
            for arg in reversed(args):
                if isinstance(arg, AgentContext) or hasattr(arg, "n_input_tokens"):
                    context = arg
                    break
        if context is None or self._context_populated:
            return
        local_result = self._local_result_path()
        if local_result is not None and local_result.is_file():
            try:
                data = json.loads(local_result.read_text(encoding="utf-8"))
                self._apply_result_to_context(data, context)
            except (OSError, json.JSONDecodeError):
                pass

    def _local_result_path(self) -> Path | None:
        logs_dir = getattr(self, "logs_dir", None)
        if logs_dir is None:
            return None
        return Path(logs_dir) / "keiko-result.json"

    async def _load_keiko_result(self, environment: BaseEnvironment) -> dict[str, Any] | None:
        local_result = self._local_result_path()
        if local_result is not None:
            local_result.parent.mkdir(parents=True, exist_ok=True)
            if not local_result.is_file() and hasattr(environment, "download_file"):
                try:
                    await environment.download_file(CONTAINER_RESULT_FILE, local_result)
                except Exception:
                    pass
            if local_result.is_file():
                try:
                    return json.loads(local_result.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    return None

        # 无挂载日志目录时兜底从容器内读取结果 JSON。
        cat_res = await self.exec_as_agent(
            environment,
            command=f"cat {shlex.quote(CONTAINER_RESULT_FILE)}",
        )
        if _exec_return_code(cat_res) == 0:
            try:
                return json.loads(getattr(cat_res, "stdout", "") or "")
            except json.JSONDecodeError:
                return None
        return None

    def _apply_result_to_context(self, data: dict[str, Any], context: AgentContext) -> None:
        usage = data.get("usage") or {}
        if isinstance(usage.get("inputTokens"), (int, float)):
            context.n_input_tokens = int(usage["inputTokens"])
        if isinstance(usage.get("outputTokens"), (int, float)):
            context.n_output_tokens = int(usage["outputTokens"])
        if isinstance(usage.get("cacheReadTokens"), (int, float)):
            context.n_cache_tokens = int(usage["cacheReadTokens"])

        perf = data.get("performance") or {}
        tools = data.get("tools") or {}
        provider = data.get("provider") or {}
        metadata = dict(getattr(context, "metadata", None) or {})
        metadata["keiko"] = {
            "runStatus": data.get("runStatus"),
            "errorReason": data.get("errorReason"),
            "modelTurns": data.get("modelTurns"),
            "durationMs": data.get("durationMs"),
            "retries": data.get("retries"),
            "compactions": data.get("compactions"),
            "questionsAnswered": data.get("questionsAnswered"),
            "cacheHitRate": usage.get("cacheHitRate"),
            "averageFirstTokenMs": perf.get("averageFirstTokenMs"),
            "tokensPerSecond": perf.get("tokensPerSecond"),
            "toolCalls": tools.get("total"),
            "toolFailed": tools.get("failed"),
            "api": provider.get("api"),
            "modelId": provider.get("modelId"),
            "thinking": provider.get("thinking"),
        }
        context.metadata = metadata
        self._context_populated = True
