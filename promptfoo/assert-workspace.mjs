import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

/**
 * 确定性工作区验证断言：在隔离工作区执行用例指定的校验命令（如 `node --test`），
 * 仅以真实文件/测试结果判分，不依赖外部 LLM Judge。
 * @param {string} _output 模型文本回复
 * @param {{ vars?: Record<string, unknown>, providerResponse?: { metadata?: Record<string, unknown> } }} context
 */
export default function verifyWorkspace(_output, context) {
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
