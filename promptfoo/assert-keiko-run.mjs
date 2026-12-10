/**
 * 检查 Keiko 执行健康度，并在 Promptfoo Web UI 中直观展示轮次、工具调用、Cache 命中率与耗时。
 * @param {string} _output 模型文本回复
 * @param {{ providerResponse?: { metadata?: Record<string, unknown> } }} context
 */
export default function checkKeikoRun(_output, context) {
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
