#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

/**
 * 解析命令行参数：支持传入一次运行的根目录（含 manifest.json 与 jobs/）或直接传入 Harbor job 目录。
 */
function parseArgs(argv) {
  const options = {
    targetDir: null,
    outJson: null,
    outMd: null,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out-json') {
      options.outJson = argv[++index]
    } else if (arg === '--out-md') {
      options.outMd = argv[++index]
    } else if (!arg.startsWith('--') && !options.targetDir) {
      options.targetDir = arg
    } else {
      throw new Error(`Usage: node summarize.mjs <run-dir-or-job-dir> [--out-json <file>] [--out-md <file>]`)
    }
  }
  if (!options.targetDir) {
    throw new Error('Missing target directory. Usage: node summarize.mjs <run-dir-or-job-dir>')
  }
  const resolved = path.resolve(options.targetDir)
  return {
    targetDir: resolved,
    outJson: path.resolve(options.outJson ?? path.join(resolved, 'summary.json')),
    outMd: path.resolve(options.outMd ?? path.join(resolved, 'report.md')),
  }
}

/** 递归扫描 Harbor 产出目录，定位每个单题 trial 的 `result.json`。 */
function discoverTrialResultFiles(rootDir) {
  const results = []
  function visit(currentDir, depth) {
    if (depth > 6) return
    let entries
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.venv') continue
        visit(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name === 'result.json') {
        const parsed = readJsonSafe(fullPath)
        if (isTrialResult(parsed, currentDir)) {
          results.push({ filePath: fullPath, trialDir: currentDir, data: parsed })
        }
      }
    }
  }
  visit(rootDir, 0)
  return results.sort((a, b) => a.filePath.localeCompare(b.filePath))
}

/** 区分单题 trial 的 `result.json` 与外层 job 级汇总 `result.json`。 */
function isTrialResult(parsed, dir) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if ('n_total_trials' in parsed || 'stats' in parsed) return false
  return (
    typeof parsed.task_name === 'string' ||
    typeof parsed.trial_name === 'string' ||
    'verifier_result' in parsed ||
    fs.existsSync(path.join(dir, 'agent', 'keiko-result.json'))
  )
}

/** 提取单题 Verifier 分数；未产出 verifier_result 时返回 null。 */
function extractReward(trial) {
  const rewards = trial?.verifier_result?.rewards
  if (!rewards || typeof rewards !== 'object') return null
  if (typeof rewards.reward === 'number' && Number.isFinite(rewards.reward)) {
    return rewards.reward
  }
  for (const value of Object.values(rewards)) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

/**
 * 将未通过题目归入 4 类失败归因，便于区分“环境问题 / Keiko 协议或封装问题 / 超时 / 模型解题失败”。
 */
function classifyTrialFailure(trial, keikoResult, installDiag, passed) {
  if (passed) return { category: 'passed', detail: null }

  const exceptionType = String(trial?.exception_info?.exception_type ?? '')
  const exceptionMessage = String(trial?.exception_info?.exception_message ?? '')
  const runStatus = String(keikoResult?.runStatus ?? '')
  const errorReason = String(keikoResult?.errorReason ?? '')
  const errorDetails = String(keikoResult?.errorDetails ?? '')
  const runnerError = String(keikoResult?.runnerError ?? '')
  const installError = String(installDiag?.error ?? '')
  const combined = [exceptionType, exceptionMessage, errorReason, errorDetails, runnerError, installError]
    .filter(Boolean)
    .join(' | ')

  // 1. 基础设施 / 容器环境故障（优先判定环境启动超时，避免误归为模型/工具超时）
  if (
    /EnvironmentStartTimeoutError|EnvironmentSetupTimeoutError|SetupTimeoutError|BuildTimeoutError|NON_GLIBC_CONTAINER|GLIBC_VERSION_MISMATCH|KEIKO_BUNDLE_|Docker|Compose|EnvironmentError|SetupError|ImagePull|OOMKilled|ECONNRESET|ENOTFOUND|rate[_ -]?limit|\b429\b|\b502\b|\b503\b|\b504\b/i.test(
      combined,
    ) ||
    (!keikoResult && Boolean(exceptionType) && !/AgentTimeoutError/i.test(exceptionType)) ||
    runStatus === 'runner_error'
  ) {
    const installFailCode = installDiag?.ok === false ? installDiag.code : null
    const runnerErrShort = runnerError ? runnerError.split(/\r?\n/)[0] : null
    return {
      category: 'infra_error',
      detail: installFailCode || runnerErrShort || errorReason || exceptionType || 'infra_error',
    }
  }

  // 2. 超时 / 死循环（仅限已进入 Agent/模型/工具阶段的超时）
  if (
    keikoResult?.timedOutByRunner === true ||
    /TimeoutError|AgentTimeoutError|MODEL_TIMEOUT|MODEL_IDLE_TIMEOUT|TOOL_TIMEOUT|MAX_TURNS_EXCEEDED/i.test(combined)
  ) {
    return {
      category: 'timeout_or_loop',
      detail: errorReason || exceptionType || 'timed_out',
    }
  }

  // 3. Keiko Harness / 模型协议问题（优先用于优化 Keiko）
  if (
    /reasoning_content|MODEL_ERROR|MODEL_EMPTY_RESPONSE|CODEMODE_|PATH_ESCAPE|PATH_FORBIDDEN|TOOL_DENIED|TOOL_NAME_|QUESTION_|APPROVAL_|SETTINGS_INVALID|INVALID_ARGUMENTS|\b400\b/i.test(
      combined,
    ) ||
    runStatus === 'failed' ||
    runStatus === 'cancelled'
  ) {
    return {
      category: 'harness_or_protocol_error',
      detail: errorReason || exceptionType || runStatus || 'protocol_error',
    }
  }

  // 4. 正常跑完但未通过 Verifier 校验
  return {
    category: 'task_failed',
    detail: 'verifier_failed',
  }
}

/** 聚合单次运行的所有 trial，计算通过率、Pass^k、Token/缓存效率与失败归因。 */
function buildSummary(targetDir, manifest, trialFiles) {
  const records = []
  const byTask = new Map()
  const failureCounts = {
    infra_error: 0,
    harness_or_protocol_error: 0,
    timeout_or_loop: 0,
    task_failed: 0,
  }
  const toolTotals = {}

  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  let tokenSamples = 0
  let cacheNumerator = 0
  let cacheDenominator = 0

  let ttftSum = 0
  let ttftCount = 0
  let tpsSum = 0
  let tpsCount = 0
  let turnsSum = 0
  let turnsCount = 0
  let durationSumMs = 0
  let durationCount = 0

  for (const { trialDir, data: trial } of trialFiles) {
    const keikoResult = readJsonSafe(path.join(trialDir, 'agent', 'keiko-result.json'))
    const installDiag = readJsonSafe(path.join(trialDir, 'agent', 'keiko-install.json'))

    const taskName = trial.task_name || path.basename(trialDir)
    const trialName = trial.trial_name || path.basename(trialDir)
    const reward = extractReward(trial)
    const passed = reward !== null && reward >= 1
    const failure = classifyTrialFailure(trial, keikoResult, installDiag, passed)
    if (!passed && failure.category in failureCounts) {
      failureCounts[failure.category] += 1
    }

    const inputTokens = firstNumber(keikoResult?.usage?.inputTokens, trial?.agent_result?.n_input_tokens)
    const outputTokens = firstNumber(keikoResult?.usage?.outputTokens, trial?.agent_result?.n_output_tokens)
    const cacheReadTokens = firstNumber(keikoResult?.usage?.cacheReadTokens, trial?.agent_result?.n_cache_tokens)
    const cacheWriteTokens = firstNumber(keikoResult?.usage?.cacheWriteTokens)
    if (inputTokens !== null || outputTokens !== null) {
      tokenSamples += 1
      totalInputTokens += inputTokens ?? 0
      totalOutputTokens += outputTokens ?? 0
      totalCacheReadTokens += cacheReadTokens ?? 0
      totalCacheWriteTokens += cacheWriteTokens ?? 0
    }
    if (inputTokens !== null && inputTokens > 0 && cacheReadTokens !== null) {
      cacheDenominator += inputTokens
      cacheNumerator += cacheReadTokens
    }

    const ttft = firstNumber(keikoResult?.performance?.averageFirstTokenMs)
    if (ttft !== null) {
      ttftSum += ttft
      ttftCount += 1
    }
    const tps = firstNumber(keikoResult?.performance?.tokensPerSecond)
    if (tps !== null) {
      tpsSum += tps
      tpsCount += 1
    }
    const turns = firstNumber(keikoResult?.modelTurns)
    if (turns !== null) {
      turnsSum += turns
      turnsCount += 1
    }
    const durationMs = firstNumber(keikoResult?.durationMs, computeIsoDurationMs(trial.started_at, trial.finished_at))
    if (durationMs !== null) {
      durationSumMs += durationMs
      durationCount += 1
    }

    if (keikoResult?.tools?.byTool && typeof keikoResult.tools.byTool === 'object') {
      for (const [toolName, info] of Object.entries(keikoResult.tools.byTool)) {
        if (!toolTotals[toolName]) {
          toolTotals[toolName] = { calls: 0, failed: 0, totalDurationMs: 0 }
        }
        toolTotals[toolName].calls += info.calls ?? 0
        toolTotals[toolName].failed += info.failed ?? 0
        toolTotals[toolName].totalDurationMs += info.totalDurationMs ?? 0
      }
    }

    const record = {
      taskName,
      trialName,
      reward,
      passed,
      failureCategory: failure.category,
      failureDetail: failure.detail,
      runStatus: keikoResult?.runStatus ?? null,
      errorReason: keikoResult?.errorReason ?? null,
      modelTurns: turns,
      durationMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      averageFirstTokenMs: ttft,
      tokensPerSecond: tps,
      toolCalls: keikoResult?.tools?.total ?? null,
      toolFailed: keikoResult?.tools?.failed ?? null,
      questionsAnswered: keikoResult?.questionsAnswered ?? null,
      retries: keikoResult?.retries ?? null,
      compactions: keikoResult?.compactions ?? null,
      exceptionType: trial?.exception_info?.exception_type ?? null,
    }
    records.push(record)

    if (!byTask.has(taskName)) byTask.set(taskName, [])
    byTask.get(taskName).push(record)
  }

  const totalTrials = records.length
  const passedTrials = records.filter((item) => item.passed).length
  const uniqueTasks = byTask.size

  const taskPassRates = []
  let tasksAllPassed = 0
  let tasksAnyPassed = 0
  let maxAttempts = 0
  for (const taskTrials of byTask.values()) {
    const passCount = taskTrials.filter((item) => item.passed).length
    const rate = taskTrials.length > 0 ? passCount / taskTrials.length : 0
    taskPassRates.push(rate)
    if (passCount === taskTrials.length && taskTrials.length > 0) tasksAllPassed += 1
    if (passCount > 0) tasksAnyPassed += 1
    if (taskTrials.length > maxAttempts) maxAttempts = taskTrials.length
  }

  const meanTaskPassRate = taskPassRates.length > 0
    ? taskPassRates.reduce((acc, value) => acc + value, 0) / taskPassRates.length
    : null
  const standardError = computeStandardError(taskPassRates)

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    targetDir,
    manifest: manifest ?? null,
    overview: {
      uniqueTasks,
      totalTrials,
      maxAttemptsPerTask: maxAttempts,
      passedTrials,
      trialPassRate: totalTrials > 0 ? passedTrials / totalTrials : null,
      meanTaskPassRate,
      standardError,
      passAtAnyRate: uniqueTasks > 0 ? tasksAnyPassed / uniqueTasks : null,
      passAllAttemptsRate: uniqueTasks > 0 ? tasksAllPassed / uniqueTasks : null,
    },
    failures: failureCounts,
    tokensAndPerformance: {
      tokenSamples,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      cacheHitRate: cacheDenominator > 0 ? cacheNumerator / cacheDenominator : null,
      avgInputTokensPerTrial: tokenSamples > 0 ? totalInputTokens / tokenSamples : null,
      avgOutputTokensPerTrial: tokenSamples > 0 ? totalOutputTokens / tokenSamples : null,
      avgFirstTokenMs: ttftCount > 0 ? ttftSum / ttftCount : null,
      avgTokensPerSecond: tpsCount > 0 ? tpsSum / tpsCount : null,
      avgModelTurns: turnsCount > 0 ? turnsSum / turnsCount : null,
      avgDurationMs: durationCount > 0 ? durationSumMs / durationCount : null,
    },
    tools: Object.fromEntries(
      Object.entries(toolTotals)
        .sort((a, b) => b[1].calls - a[1].calls)
        .map(([name, info]) => [
          name,
          {
            ...info,
            failureRate: info.calls > 0 ? info.failed / info.calls : 0,
          },
        ]),
    ),
    trials: records,
  }
}

/** 渲染便于团队审阅与版本归档的 Markdown 评测报告（同时兼容 schema v1/v2 manifest）。 */
function renderMarkdownReport(summary) {
  const { overview, failures, tokensAndPerformance, manifest, tools, trials } = summary
  const lines = []
  lines.push('# Keiko Benchmark Report')
  lines.push('')
  lines.push(`- **Generated At**: ${summary.generatedAt}`)
  if (manifest) {
    const keikoCommit = manifest.keikoCommit ?? manifest.gitCommit ?? null
    const keikoDirty = manifest.keikoDirty ?? manifest.gitDirty ?? false
    const bundleShaShort =
      typeof manifest.bundleSha256 === 'string' && manifest.bundleSha256 !== 'unknown'
        ? manifest.bundleSha256.slice(0, 12)
        : null
    const keikoMetaParts = [`\`${manifest.keikoVersion ?? 'unknown'}\``]
    if (keikoCommit) {
      keikoMetaParts.push(`@ \`${keikoCommit}\`${keikoDirty ? ' *(dirty)*' : ''}`)
    }
    if (bundleShaShort) {
      keikoMetaParts.push(`(sha256: \`${bundleShaShort}\`)`)
    }

    lines.push(`- **Run ID**: \`${manifest.runId ?? 'unknown'}\` (${manifest.mode ?? 'custom'})`)
    lines.push(`- **Dataset**: \`${manifest.dataset ?? 'unknown'}\``)
    lines.push(`- **Keiko**: ${keikoMetaParts.join(' ')}`)
    if (manifest.benchCommit) {
      lines.push(`- **Bench Harness**: \`${manifest.benchCommit}\`${manifest.benchDirty ? ' *(dirty)*' : ''}`)
    }
    lines.push(`- **Model**: \`${manifest.modelId ?? 'unknown'}\` | API: \`${manifest.api ?? 'unknown'}\` | Thinking: \`${manifest.thinking ?? 'unknown'}\``)
    lines.push(`- **Base URL**: \`${manifest.baseUrl ?? 'unknown'}\``)
  }
  lines.push('')

  lines.push('## 1. Core Score')
  lines.push('')
  lines.push('| Metric | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Unique Tasks | ${overview.uniqueTasks} |`)
  lines.push(`| Total Trials | ${overview.totalTrials} (max ${overview.maxAttemptsPerTask} attempts/task) |`)
  lines.push(`| Passed Trials | ${overview.passedTrials} / ${overview.totalTrials} (${formatPercent(overview.trialPassRate)}) |`)
  lines.push(
    `| Mean Task Resolution Rate | ${formatPercent(overview.meanTaskPassRate)}${overview.standardError !== null ? ` (±${(overview.standardError * 100).toFixed(1)}%)` : ''} |`,
  )
  if (overview.maxAttemptsPerTask > 1) {
    lines.push(`| Pass^${overview.maxAttemptsPerTask} (All Attempts Passed) | ${formatPercent(overview.passAllAttemptsRate)} |`)
    lines.push(`| Pass@${overview.maxAttemptsPerTask} (Any Attempt Passed) | ${formatPercent(overview.passAtAnyRate)} |`)
  }
  lines.push('')

  lines.push('## 2. Failure Attribution')
  lines.push('')
  lines.push('| Category | Count | Meaning |')
  lines.push('| --- | ---: | --- |')
  lines.push(`| \`infra_error\` | ${failures.infra_error} | 非 glibc / 容器异常 / API 429-5xx / 启动失败（优先排查环境） |`)
  lines.push(`| \`harness_or_protocol_error\` | ${failures.harness_or_protocol_error} | 协议 400 / reasoning_content / 工具或权限异常（优先优化 Keiko） |`)
  lines.push(`| \`timeout_or_loop\` | ${failures.timeout_or_loop} | 模型或工具超时、陷入死循环 |`)
  lines.push(`| \`task_failed\` | ${failures.task_failed} | Run 正常结束但未通过 Verifier 断言 |`)
  lines.push('')

  lines.push('## 3. Token, Cache & Latency')
  lines.push('')
  lines.push('| Metric | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Total Input Tokens | ${formatInteger(tokensAndPerformance.totalInputTokens)} |`)
  lines.push(`| Total Output Tokens | ${formatInteger(tokensAndPerformance.totalOutputTokens)} |`)
  lines.push(`| Total Cache Read Tokens | ${formatInteger(tokensAndPerformance.totalCacheReadTokens)} |`)
  lines.push(`| Prompt Cache Hit Rate | ${formatPercent(tokensAndPerformance.cacheHitRate)} |`)
  lines.push(`| Avg Model Turns / Trial | ${formatFloat(tokensAndPerformance.avgModelTurns, 1)} |`)
  lines.push(`| Avg TTFT | ${tokensAndPerformance.avgFirstTokenMs !== null ? `${Math.round(tokensAndPerformance.avgFirstTokenMs)} ms` : 'N/A'} |`)
  lines.push(`| Avg Output Speed | ${tokensAndPerformance.avgTokensPerSecond !== null ? `${tokensAndPerformance.avgTokensPerSecond.toFixed(1)} tok/s` : 'N/A'} |`)
  lines.push(`| Avg Trial Duration | ${tokensAndPerformance.avgDurationMs !== null ? `${(tokensAndPerformance.avgDurationMs / 1000).toFixed(1)} s` : 'N/A'} |`)
  lines.push('')

  const toolEntries = Object.entries(tools)
  if (toolEntries.length > 0) {
    lines.push('## 4. Tool Usage Summary')
    lines.push('')
    lines.push('| Tool | Calls | Failed | Failure Rate |')
    lines.push('| --- | ---: | ---: | ---: |')
    for (const [name, info] of toolEntries) {
      lines.push(`| \`${name}\` | ${info.calls} | ${info.failed} | ${formatPercent(info.failureRate)} |`)
    }
    lines.push('')
  }

  lines.push('## 5. Per-Trial Breakdown')
  lines.push('')
  lines.push('| Task | Status | Category | Turns | Duration | Input / Cache / Output | Detail |')
  lines.push('| --- | :---: | --- | ---: | ---: | --- | --- |')
  for (const item of trials) {
    const statusText = item.passed ? 'PASS' : 'FAIL'
    const durationText = item.durationMs !== null ? `${(item.durationMs / 1000).toFixed(1)}s` : '-'
    const tokenText = `${formatCompact(item.inputTokens)} / ${formatCompact(item.cacheReadTokens)} / ${formatCompact(item.outputTokens)}`
    const detailText = escapePipe(item.failureDetail || item.errorReason || item.exceptionType || '-')
    lines.push(
      `| \`${escapePipe(item.taskName)}\` | ${statusText} | \`${item.failureCategory}\` | ${item.modelTurns ?? '-'} | ${durationText} | ${tokenText} | ${detailText} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function computeIsoDurationMs(startedAt, finishedAt) {
  if (typeof startedAt !== 'string' || typeof finishedAt !== 'string') return null
  const start = Date.parse(startedAt)
  const end = Date.parse(finishedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
  return end - start
}

function computeStandardError(values) {
  if (values.length <= 1) return null
  const mean = values.reduce((acc, value) => acc + value, 0) / values.length
  const variance = values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (values.length - 1)
  return Math.sqrt(variance / values.length)
}

function formatPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : 'N/A'
}

function formatInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : 'N/A'
}

function formatFloat(value, digits) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'N/A'
}

function formatCompact(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

function escapePipe(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const manifest = readJsonSafe(path.join(options.targetDir, 'manifest.json'))
  const trialFiles = discoverTrialResultFiles(options.targetDir)

  const summary = buildSummary(options.targetDir, manifest, trialFiles)
  fs.mkdirSync(path.dirname(options.outJson), { recursive: true })
  fs.writeFileSync(options.outJson, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

  const markdown = renderMarkdownReport(summary)
  fs.mkdirSync(path.dirname(options.outMd), { recursive: true })
  fs.writeFileSync(options.outMd, markdown, 'utf8')

  console.log(
    [
      `[keiko-bench] Summarized ${summary.overview.totalTrials} trial(s) across ${summary.overview.uniqueTasks} task(s).`,
      `  Pass Rate : ${summary.overview.passedTrials}/${summary.overview.totalTrials} (${formatPercent(summary.overview.trialPassRate)})`,
      `  Cache Hit : ${formatPercent(summary.tokensAndPerformance.cacheHitRate)}`,
      `  Failures  : infra=${summary.failures.infra_error}, harness/proto=${summary.failures.harness_or_protocol_error}, timeout=${summary.failures.timeout_or_loop}, task_failed=${summary.failures.task_failed}`,
      `  JSON      : ${options.outJson}`,
      `  Report    : ${options.outMd}`,
    ].join('\n'),
  )
}

main()
