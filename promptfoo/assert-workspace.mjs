import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 确定性工作区验证断言：在隔离工作区执行用例指定的校验命令（如 `node --test`），
 * 仅以真实文件/测试结果判分，不依赖外部 LLM Judge。
 * @param {string} _output 模型文本回复
 * @param {{ vars?: Record<string, unknown>, providerResponse?: { metadata?: Record<string, unknown> } }} context
 */
export function verifyWorkspace(_output, context) {
  const meta = context?.providerResponse?.metadata ?? {}
  const workspaceDir = meta.workspaceDir
  const verifyCmd = context?.vars?.verifyCmd

  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return {
      pass: false,
      score: 0,
      reason: `Workspace directory missing (runStatus=${meta.runStatus ?? 'unknown'})`,
    }
  }

  if (!verifyCmd || typeof verifyCmd !== 'string') {
    return {
      pass: meta.runStatus === 'completed',
      score: meta.runStatus === 'completed' ? 1 : 0,
      reason: `No verifyCmd configured; runStatus=${meta.runStatus ?? 'unknown'}`,
    }
  }

  const res = spawnSync('bash', ['-lc', verifyCmd], {
    cwd: workspaceDir,
    encoding: 'utf8',
    timeout: 60_000,
  })

  const merged = [res.stdout, res.stderr]
    .filter(Boolean)
    .join('\n')
    .trim()
    .slice(-800)

  const pass = res.status === 0
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `PASS (${verifyCmd})\n${merged}`.trim()
      : `FAIL (exit=${res.status}, cmd=${verifyCmd})\n${merged}`.trim(),
  }
}

/**
 * 检查 Keiko 执行健康度，并在 Promptfoo Web UI 中直观展示轮次、工具调用、Cache 命中率与耗时。
 * @param {string} _output 模型文本回复
 * @param {{ providerResponse?: { metadata?: Record<string, unknown> } }} context
 */
export function checkKeikoRun(_output, context) {
  const meta = context?.providerResponse?.metadata ?? {}
  const status = meta.runStatus ?? 'unknown'
  const turns = meta.modelTurns ?? 0
  const toolTotal = meta.tools?.total ?? 0
  const toolFailed = meta.tools?.failed ?? 0
  const cachePct =
    typeof meta.cacheHitRate === 'number' ? `${(meta.cacheHitRate * 100).toFixed(1)}%` : 'N/A'
  const durationStr =
    typeof meta.durationMs === 'number' ? `${(meta.durationMs / 1000).toFixed(1)}s` : 'N/A'
  const ttftStr =
    typeof meta.averageFirstTokenMs === 'number' ? `${Math.round(meta.averageFirstTokenMs)}ms` : 'N/A'

  const pass = status === 'completed'
  const summary = `status=${status}, turns=${turns}, tools=${toolTotal}(${toolFailed}err), cache=${cachePct}, ttft=${ttftStr}, time=${durationStr}`
  return {
    pass,
    score: pass ? 1 : 0,
    reason: meta.errorReason ? `${summary} | error=${meta.errorReason}` : summary,
  }
}

export default verifyWorkspace
