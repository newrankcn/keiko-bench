#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HARBOR_DIR = path.dirname(fileURLToPath(import.meta.url))
const BENCH_ROOT = path.resolve(HARBOR_DIR, '..')

/**
 * 解析命令行参数：支持指定某次运行目录，省略时自动追踪 `runs/` 下最新一次运行。
 * @param {string[]} argv 命令行参数
 * @returns {{ runDir: string | null, runsRoot: string, intervalSec: number, once: boolean }}
 */
function parseArgs(argv) {
  const runsEnv = process.env.KEIKO_BENCH_RUNS_DIR || 'runs'
  const runsRoot = path.isAbsolute(runsEnv) ? runsEnv : path.join(BENCH_ROOT, runsEnv)
  const options = {
    runDir: null,
    runsRoot,
    intervalSec: 2,
    once: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--interval' || arg === '-n') {
      const value = Number(argv[++index])
      if (!Number.isFinite(value) || value < 0.5) {
        throw new Error(`Invalid --interval value: ${value}`)
      }
      options.intervalSec = value
    } else if (arg === '--once') {
      options.once = true
    } else if (arg === '-h' || arg === '--help') {
      printUsage()
      process.exit(0)
    } else if (!arg.startsWith('--') && !options.runDir) {
      options.runDir = path.resolve(arg)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function printUsage() {
  console.log(`Keiko Benchmark Live Progress Watcher

Usage:
  bash harbor/run.sh watch [run-dir] [--interval <sec>] [--once]

Options:
  run-dir              指定 runs/<run-id> 目录；省略时自动监听最新一次运行
  --interval, -n <sec> 刷新间隔秒数（默认 2）
  --once               仅输出一次快照后退出（不循环清屏）
`)
}

/** 定位最新创建的运行目录。 */
function findLatestRunDir(runsRoot) {
  if (!fs.existsSync(runsRoot)) return null
  const dirs = fs
    .readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(runsRoot, entry.name)
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs, name: entry.name }
    })
    .sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs)
  return dirs[0]?.fullPath ?? null
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 扫描运行目录下所有已创建的 Harbor 单题 trial 目录（含尚在环境启动中、未生成 result.json 的目录）。
 * @param {string} runDir 运行根目录
 * @returns {string[]} trial 目录绝对路径列表
 */
function discoverTrialDirs(runDir) {
  const jobsRoot = fs.existsSync(path.join(runDir, 'jobs')) ? path.join(runDir, 'jobs') : runDir
  const discovered = new Set()

  function visit(currentDir, depth) {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    const names = new Set(entries.map((entry) => entry.name))
    const isTrialDir =
      names.has('trial.log') ||
      names.has('agent') ||
      names.has('verifier') ||
      (names.has('result.json') && !isOuterJobResult(path.join(currentDir, 'result.json')))

    if (isTrialDir && currentDir !== jobsRoot) {
      discovered.add(currentDir)
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.venv') continue
      visit(path.join(currentDir, entry.name), depth + 1)
    }
  }

  visit(jobsRoot, 0)
  return [...discovered].sort()
}

function isOuterJobResult(filePath) {
  const parsed = readJsonSafe(filePath)
  if (!parsed || typeof parsed !== 'object') return false
  return 'n_total_trials' in parsed || 'stats' in parsed
}

/** 读取文本文件最后几行非空内容（从尾部读取，避免大文件拖慢刷新）。 */
function readTailLines(filePath, maxLines = 8, maxBytes = 65_536) {
  if (!fs.existsSync(filePath)) return []
  try {
    const stat = fs.statSync(filePath)
    if (stat.size === 0) return []
    const start = Math.max(0, stat.size - maxBytes)
    const length = stat.size - start
    const fd = fs.openSync(filePath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(length)
      fs.readSync(fd, buffer, 0, length, start)
      const text = buffer.toString('utf8')
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
      return lines.slice(-maxLines)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
}

/**
 * 解析 `keiko-events.jsonl` 文本内容，提取当前轮次、活跃工具、重试/压缩数及可读事件流。
 * @param {string} content JSONL 文本
 * @param {number} mtimeMs 文件最后修改时间戳（毫秒）
 */
function parseKeikoEventsContent(content, mtimeMs) {
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0) return null

  let maxTurn = 0
  let toolTotal = 0
  let toolFailed = 0
  let retries = 0
  let compactions = 0
  let activeTool = null
  let lastTool = null
  let lastEventType = null
  let terminalStatus = null
  const recentFeed = []

  const runningTools = new Map()

  for (const line of lines) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const type = event.type || 'unknown'
    const data = event.data || {}
    lastEventType = type

    if (type === 'model.request_started') {
      if (typeof data.turn === 'number' && data.turn > maxTurn) maxTurn = data.turn
      recentFeed.push(`Turn ${data.turn ?? '?'} model request started`)
    } else if (type === 'model.request_finished') {
      if (typeof data.turn === 'number' && data.turn > maxTurn) maxTurn = data.turn
      const outTok = typeof data.outputTokens === 'number' ? ` out=${data.outputTokens}` : ''
      const ttft = typeof data.firstTokenMs === 'number' ? ` ttft=${Math.round(data.firstTokenMs)}ms` : ''
      const reason = data.errorCode ? ` err=${data.errorCode}` : data.finishReason ? ` (${data.finishReason})` : ''
      recentFeed.push(`Turn ${data.turn ?? '?'} model finished${reason}${outTok}${ttft}`)
    } else if (type === 'model.retry') {
      if (data.phase === 'auto_retry_start' || data.phase === 'summarization_retry_attempt_start') {
        retries += 1
      }
      recentFeed.push(`model.retry (${data.phase ?? 'retry'})`)
    } else if (type === 'context.compacted') {
      compactions += 1
      recentFeed.push('context.compacted')
    } else if (type === 'tool.started') {
      toolTotal += 1
      const name = data.name || 'unknown'
      if (data.toolCallId) runningTools.set(data.toolCallId, name)
      activeTool = name
      lastTool = name
      recentFeed.push(`tool.started: ${name}`)
    } else if (type === 'tool.finished') {
      const name = data.name || (data.toolCallId && runningTools.get(data.toolCallId)) || 'unknown'
      if (data.toolCallId) runningTools.delete(data.toolCallId)
      if (data.status && data.status !== 'succeeded') toolFailed += 1
      lastTool = name
      const dur = typeof data.durationMs === 'number' ? ` (${(data.durationMs / 1000).toFixed(1)}s)` : ''
      recentFeed.push(`tool.finished: ${name} -> ${data.status ?? 'done'}${dur}`)
    } else if (type === 'question.requested') {
      recentFeed.push('question.requested (auto-answering)')
    } else if (type === 'run.completed' || type === 'run.failed' || type === 'run.cancelled') {
      terminalStatus = type.slice(4)
      recentFeed.push(type)
    }
  }

  const currentRunning = [...runningTools.values()]
  activeTool = currentRunning.length > 0 ? currentRunning[currentRunning.length - 1] : null

  return {
    eventsCount: lines.length,
    mtimeMs,
    maxTurn,
    toolTotal,
    toolFailed,
    retries,
    compactions,
    activeTool,
    lastTool,
    lastEventType,
    terminalStatus,
    recentFeed: recentFeed.slice(-6),
  }
}

/** 读取宿主机已落盘的 `keiko-events.jsonl`。 */
function parseKeikoEvents(eventsPath) {
  if (!fs.existsSync(eventsPath)) return null
  try {
    const stat = fs.statSync(eventsPath)
    const content = fs.readFileSync(eventsPath, 'utf8')
    return parseKeikoEventsContent(content, stat.mtimeMs)
  } catch {
    return null
  }
}

/** 列出当前运行中的 Docker 容器，供 Harbor 未实时挂载 `/logs/agent` 时直接从容器读取事件流。 */
function listRunningContainers() {
  try {
    const out = execFileSync(
      'docker',
      ['ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 },
    )
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [id, name = '', project = ''] = line.split('\t')
        return { id, name, project }
      })
  } catch {
    return []
  }
}

/** 根据 trial 目录名（如 `vllm-deepseek-streaming__lzhr5ub`）匹配对应的运行中主容器。 */
function findTrialContainer(dirName, runningContainers) {
  const needle = dirName.toLowerCase()
  const matches = runningContainers.filter(
    (c) =>
      c.project.toLowerCase().includes(needle) ||
      c.name.toLowerCase().includes(needle),
  )
  if (matches.length === 0) return null
  return (
    matches.find((c) => !/verifier/i.test(c.name) && !/verifier/i.test(c.project)) ||
    matches[0]
  )
}

/** 从运行中容器实时读取 `/logs/agent/keiko-events.jsonl` 与 `/logs/agent/keiko-gateway.log`。 */
function readLiveContainerTelemetry(containerId) {
  let events = null
  let gatewayTail = []
  try {
    const out = execFileSync(
      'docker',
      [
        'exec',
        containerId,
        'sh',
        '-c',
        'if [ -f /logs/agent/keiko-events.jsonl ]; then stat -c %Y /logs/agent/keiko-events.jsonl 2>/dev/null || echo 0; cat /logs/agent/keiko-events.jsonl; fi',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, maxBuffer: 16 * 1024 * 1024 },
    )
    if (out.trim().length > 0) {
      const nl = out.indexOf('\n')
      if (nl !== -1) {
        const mtimeSec = Number(out.slice(0, nl).trim())
        const mtimeMs = Number.isFinite(mtimeSec) && mtimeSec > 0 ? mtimeSec * 1000 : Date.now()
        events = parseKeikoEventsContent(out.slice(nl + 1), mtimeMs)
      }
    }
  } catch {
    // 容器可能尚未启动完成或刚退出，静默忽略
  }

  if (!events) {
    try {
      const gwOut = execFileSync(
        'docker',
        ['exec', containerId, 'sh', '-c', 'tail -n 3 /logs/agent/keiko-gateway.log 2>/dev/null || true'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 },
      )
      gatewayTail = gwOut.split(/\r?\n/).filter((line) => line.trim().length > 0)
    } catch {
      // 忽略
    }
  }

  return { events, gatewayTail }
}

/** 汇总单个 trial 当前所处阶段、耗时、进度细节与最近日志。 */
function inspectTrial(trialDir, runningContainers) {
  const dirName = path.basename(trialDir)
  const taskName = dirName.includes('__') ? dirName.split('__')[0] : dirName
  const trialStat = fs.statSync(trialDir)

  const trialResult = readJsonSafe(path.join(trialDir, 'result.json'))
  const keikoResult = readJsonSafe(path.join(trialDir, 'agent', 'keiko-result.json'))
  const installDiag = readJsonSafe(path.join(trialDir, 'agent', 'keiko-install.json'))
  let events = parseKeikoEvents(path.join(trialDir, 'agent', 'keiko-events.jsonl'))
  const trialLogTail = readTailLines(path.join(trialDir, 'trial.log'), 4)
  let gatewayLogTail = readTailLines(path.join(trialDir, 'agent', 'keiko-gateway.log'), 3)

  // Harbor 0.28+ 在运行期间不实时 bind-mount `/logs/agent`，直接从运行中容器实时抓取事件流。
  if (!trialResult && !keikoResult && !events) {
    const container = findTrialContainer(dirName, runningContainers)
    if (container) {
      const live = readLiveContainerTelemetry(container.id)
      if (live.events) events = live.events
      if (gatewayLogTail.length === 0 && live.gatewayTail.length > 0) {
        gatewayLogTail = live.gatewayTail
      }
    }
  }

  const startedMs = trialResult?.started_at ? Date.parse(trialResult.started_at) : trialStat.birthtimeMs || trialStat.mtimeMs
  const finishedMs = trialResult?.finished_at ? Date.parse(trialResult.finished_at) : null
  const elapsedMs = Math.max(0, (finishedMs ?? Date.now()) - startedMs)

  let phase = 'ENV_SETUP'
  let detail = cleanLogLine(trialLogTail[trialLogTail.length - 1] || 'waiting for docker environment...')
  let turnsText = '-'
  let toolsText = '-'

  if (trialResult) {
    const reward = extractReward(trialResult)
    if (reward !== null && reward >= 1) {
      phase = 'PASS'
      detail = `reward=${reward}`
    } else if (trialResult.exception_info?.exception_type) {
      phase = 'ERROR'
      detail = `${trialResult.exception_info.exception_type}: ${trialResult.exception_info.exception_message || ''}`
    } else {
      phase = 'FAIL'
      detail = keikoResult?.errorReason || (reward !== null ? `reward=${reward}` : 'verifier_failed')
    }
  } else if (keikoResult) {
    phase = 'VERIFYING'
    detail = `keiko=${keikoResult.runStatus}${keikoResult.errorReason ? ` (${keikoResult.errorReason})` : ''}`
  } else if (events) {
    phase = 'RUNNING'
    const idleSec = Math.max(0, Math.round((Date.now() - events.mtimeMs) / 1000))
    if (events.activeTool) {
      detail = `running tool: ${events.activeTool} (idle ${idleSec}s)`
    } else if (events.lastEventType === 'model.request_started') {
      detail = `thinking / waiting model (idle ${idleSec}s)`
    } else {
      detail = `${events.lastEventType || 'running'} (idle ${idleSec}s)`
    }
  } else if (installDiag) {
    phase = installDiag.ok ? 'STARTING_GW' : 'INSTALL_ERR'
    detail = installDiag.ok
      ? `installed ${installDiag.bundle || 'keiko'} (${installDiag.nodeVersion || 'node'})`
      : installDiag.error || installDiag.code || 'install failed'
    if (installDiag.ok && gatewayLogTail.length > 0) {
      detail = cleanLogLine(gatewayLogTail[gatewayLogTail.length - 1])
    }
  }

  const turns = keikoResult?.modelTurns ?? events?.maxTurn ?? null
  if (typeof turns === 'number' && turns > 0) turnsText = String(turns)
  const toolTotal = keikoResult?.tools?.total ?? events?.toolTotal ?? null
  const toolFailed = keikoResult?.tools?.failed ?? events?.toolFailed ?? 0
  if (typeof toolTotal === 'number' && toolTotal > 0) {
    toolsText = toolFailed > 0 ? `${toolTotal}(${toolFailed}err)` : String(toolTotal)
  }

  return {
    taskName,
    dirName,
    phase,
    elapsedMs,
    turnsText,
    toolsText,
    detail: detail.slice(0, 72),
    feed: events?.recentFeed ?? trialLogTail.map(cleanLogLine),
    isActive: !trialResult,
  }
}

function extractReward(trial) {
  const rewards = trial?.verifier_result?.rewards
  if (!rewards || typeof rewards !== 'object') return null
  if (typeof rewards.reward === 'number' && Number.isFinite(rewards.reward)) return rewards.reward
  for (const value of Object.values(rewards)) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

/** 抓取宿主机正在执行的 docker pull / build / compose 子进程，直观判断环境准备卡在拉取还是构建。 */
function getActiveDockerActivity() {
  const lines = []
  try {
    const psOut = execFileSync('ps', ['-eo', 'etime=,args='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const raw of psOut.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      if (/\bdocker(\s+compose|\s+buildx|\s+pull|\s+build)\b/i.test(line)) {
        lines.push(line.slice(0, 110))
      }
    }
  } catch {
    // 忽略进程查询失败
  }

  let runningContainers = 0
  try {
    const out = execFileSync('docker', ['ps', '-q'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
    runningContainers = out.split(/\r?\n/).filter(Boolean).length
  } catch {
    runningContainers = -1
  }

  let imagesDisk = null
  try {
    const out = execFileSync('docker', ['system', 'df', '--format', '{{.Type}}: {{.TotalCount}} ({{.Size}})'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
    imagesDisk = out
      .split(/\r?\n/)
      .filter((line) => line.startsWith('Images:') || line.startsWith('Build Cache:'))
      .join(' | ')
  } catch {
    imagesDisk = null
  }

  return { commands: lines.slice(0, 4), runningContainers, imagesDisk }
}

function cleanLogLine(line) {
  return String(line).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim()
}

function formatDuration(ms) {
  const totalSec = Math.floor(ms / 1000)
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m${String(secs).padStart(2, '0')}s`
  return `${mins}m${String(secs).padStart(2, '0')}s`
}

function pad(text, width) {
  const str = String(text)
  return str.length >= width ? `${str.slice(0, width - 1)}…` : str.padEnd(width)
}

function renderSnapshot(runDir, intervalSec, once) {
  const manifest = readJsonSafe(path.join(runDir, 'manifest.json'))
  const trialDirs = discoverTrialDirs(runDir)
  const runningContainers = listRunningContainers()
  const trials = trialDirs.map((dir) => inspectTrial(dir, runningContainers))
  const dockerActivity = getActiveDockerActivity()

  const counts = {
    total: trials.length,
    pass: trials.filter((t) => t.phase === 'PASS').length,
    fail: trials.filter((t) => t.phase === 'FAIL' || t.phase === 'ERROR').length,
    active: trials.filter((t) => t.isActive).length,
  }

  const lines = []
  const nowStr = new Date().toLocaleTimeString('en-GB', { hour12: false })
  lines.push(`=== Keiko Benchmark Live Watch (${nowStr}${once ? '' : `, refresh ${intervalSec}s, Ctrl+C to exit`}) ===`)
  lines.push(`Run Dir : ${runDir}`)
  if (manifest) {
    const createdMs = manifest.createdAt ? Date.parse(manifest.createdAt) : null
    const runElapsed = createdMs ? ` | Elapsed: ${formatDuration(Date.now() - createdMs)}` : ''
    lines.push(
      `Target  : Keiko ${manifest.keikoVersion ?? 'unknown'}${manifest.keikoCommit ? ` @ ${manifest.keikoCommit}` : ''} | Mode: ${manifest.mode ?? '?'} | Dataset: ${manifest.dataset ?? '?'}`,
    )
    lines.push(
      `Model   : ${manifest.modelId ?? '?'} (${manifest.api ?? '?'}, thinking=${manifest.thinking ?? '?'})${runElapsed}`,
    )
  }
  const containerStr = dockerActivity.runningContainers >= 0 ? `Containers: ${dockerActivity.runningContainers}` : 'Containers: N/A'
  lines.push(
    `Progress: discovered=${counts.total} | active=${counts.active} | pass=${counts.pass} | fail=${counts.fail} | ${containerStr}${dockerActivity.imagesDisk ? ` | ${dockerActivity.imagesDisk}` : ''}`,
  )

  if (dockerActivity.commands.length > 0) {
    lines.push('')
    lines.push('Active Docker Commands:')
    for (const cmd of dockerActivity.commands) {
      lines.push(`  > ${cmd}`)
    }
  }

  lines.push('')
  if (trials.length === 0) {
    lines.push('Waiting for Harbor to create trial directories (downloading dataset / preparing first environment)...')
  } else {
    lines.push(`${pad('TASK', 32)} ${pad('PHASE', 12)} ${pad('TIME', 9)} ${pad('TURN', 5)} ${pad('TOOLS', 10)} DETAIL`)
    lines.push('-'.repeat(110))
    for (const item of trials) {
      lines.push(
        `${pad(item.taskName, 32)} ${pad(item.phase, 12)} ${pad(formatDuration(item.elapsedMs), 9)} ${pad(item.turnsText, 5)} ${pad(item.toolsText, 10)} ${item.detail}`,
      )
    }

    const activeTrials = trials.filter((t) => t.isActive)
    const focusTrials = activeTrials.length > 0 ? activeTrials.slice(0, 3) : trials.slice(-2)
    lines.push('')
    lines.push('Recent Activity:')
    for (const item of focusTrials) {
      if (item.feed.length === 0) continue
      lines.push(`  [${item.taskName}]`)
      for (const entry of item.feed.slice(-4)) {
        lines.push(`    - ${entry.slice(0, 105)}`)
      }
    }
  }

  const reportPath = path.join(runDir, 'report.md')
  if (fs.existsSync(reportPath)) {
    lines.push('')
    lines.push(`Report ready: ${reportPath}`)
  }

  if (!once && process.stdout.isTTY) {
    process.stdout.write('\x1b[2J\x1b[H')
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const runDir = options.runDir || findLatestRunDir(options.runsRoot)
  if (!runDir || !fs.existsSync(runDir)) {
    console.error(`[keiko-bench] 未找到运行目录（扫描路径: ${options.runsRoot}）。请先启动 smoke/sample/full，或显式传入 runs/<run-id>。`)
    process.exit(1)
  }

  renderSnapshot(runDir, options.intervalSec, options.once)
  if (options.once) return

  const timer = setInterval(() => {
    const targetDir = options.runDir || findLatestRunDir(options.runsRoot) || runDir
    renderSnapshot(targetDir, options.intervalSec, false)
  }, Math.round(options.intervalSec * 1000))

  const stop = () => {
    clearInterval(timer)
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

try {
  main()
} catch (error) {
  console.error(`[keiko-bench] Error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
