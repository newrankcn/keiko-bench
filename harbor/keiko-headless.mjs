#!/usr/bin/env node

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const SUPPORTED_APIS = new Set([
  'openai-chat-completions',
  'anthropic-messages',
  'openai-responses',
  'google-generative-ai',
])

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const TERMINAL_EVENT_TYPES = new Set(['run.completed', 'run.failed', 'run.cancelled'])

const DEFAULT_QUESTION_REPLY =
  'This is a non-interactive automated benchmark environment. No human is available to respond. Make the most reasonable autonomous decision from the task instructions and environment, and continue directly.'

/**
 * 解析命令行参数与环境变量，构造单次无头评测配置。
 * 当传入 `--input-file` 时会立即读入内存并删除临时文件，避免 API Key 滞留容器磁盘。
 * @param {string[]} argv 命令行参数（不含 node 与脚本路径）
 * @returns {Record<string, unknown>} 规范化后的执行配置
 */
function loadExecutionConfig(argv) {
  const cli = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`)
    }
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Option --${key} requires a value`)
    }
    cli[key] = value
    index += 1
  }

  let fileConfig = {}
  if (cli['input-file']) {
    const inputPath = path.resolve(cli['input-file'])
    try {
      fileConfig = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
    } finally {
      // 立即删除含敏感 API Key 的临时输入文件，避免被任务进程或后续日志读取。
      try {
        fs.rmSync(inputPath, { force: true })
      } catch {
        // 清理失败不阻断执行，但仍应尽量保证权限受控。
      }
    }
  }

  const providerFile = isPlainObject(fileConfig.provider) ? fileConfig.provider : {}
  const instruction = firstString(cli.instruction, fileConfig.instruction, process.env.KEIKO_BENCH_INSTRUCTION)
  if (!instruction || !instruction.trim()) {
    throw new Error('Missing benchmark task instruction (--instruction or --input-file)')
  }

  const api = firstString(cli.api, providerFile.api, process.env.KEIKO_BENCH_API, 'openai-chat-completions')
  if (!SUPPORTED_APIS.has(api)) {
    throw new Error(`Unsupported KEIKO_BENCH_API "${api}"; expected one of: ${[...SUPPORTED_APIS].join(', ')}`)
  }

  const baseUrl = firstString(cli['base-url'], providerFile.baseUrl, process.env.KEIKO_BENCH_BASE_URL, 'https://api.deepseek.com')
  const apiKey = firstString(cli['api-key'], providerFile.apiKey, process.env.KEIKO_BENCH_API_KEY)
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Missing model provider API key (KEIKO_BENCH_API_KEY)')
  }

  const modelId = firstString(cli['model-id'], providerFile.modelId, process.env.KEIKO_BENCH_MODEL_ID, 'deepseek-flash')
  const thinkingRaw = firstString(cli.thinking, providerFile.thinking, process.env.KEIKO_BENCH_THINKING, 'high').toLowerCase()
  const thinking = thinkingRaw === 'on' || thinkingRaw === 'true' ? 'high' : thinkingRaw === 'false' ? 'off' : thinkingRaw
  if (!THINKING_LEVELS.includes(thinking)) {
    throw new Error(`Unsupported thinking level "${thinking}"; expected one of: ${THINKING_LEVELS.join(', ')}`)
  }

  const thinkingMode = optionalString(cli['thinking-mode'], providerFile.thinkingMode, process.env.KEIKO_BENCH_THINKING_MODE)
  const reasoningSummary = optionalString(cli['reasoning-summary'], providerFile.reasoningSummary, process.env.KEIKO_BENCH_REASONING_SUMMARY)
  const promptCacheKeyMode = optionalString(
    cli['prompt-cache-key-mode'],
    providerFile.promptCacheKeyMode,
    process.env.KEIKO_BENCH_PROMPT_CACHE_KEY_MODE,
  )
  const strictTools = optionalBoolean(cli['strict-tools'], providerFile.strictTools, process.env.KEIKO_BENCH_STRICT_TOOLS)
  const maxOutputTokens = parsePositiveInt(
    firstDefined(cli['max-output-tokens'], providerFile.maxOutputTokens, process.env.KEIKO_BENCH_MAX_OUTPUT_TOKENS, 32768),
    'maxOutputTokens',
  )
  const contextWindow = optionalPositiveInt(
    firstDefined(cli['context-window'], providerFile.contextWindow, process.env.KEIKO_BENCH_CONTEXT_WINDOW),
    'contextWindow',
  )
  const runTimeoutSec = optionalNonNegativeInt(
    firstDefined(cli['run-timeout-sec'], fileConfig.runTimeoutSec, process.env.KEIKO_BENCH_RUN_TIMEOUT_SEC),
    'runTimeoutSec',
  ) ?? 0

  const cwd = path.resolve(firstString(cli.cwd, fileConfig.cwd, process.cwd()))
  const keikoRoot = path.resolve(firstString(cli['keiko-root'], fileConfig.keikoRoot, process.env.KEIKO_BENCH_KEIKO_ROOT, '/opt/keiko'))
  const dataRoot = path.resolve(firstString(cli['data-root'], fileConfig.dataRoot, process.env.KEIKO_BENCH_DATA_ROOT, '/opt/keiko-bench/data'))
  const logsDir = path.resolve(firstString(cli['logs-dir'], fileConfig.logsDir, process.env.KEIKO_BENCH_LOGS_DIR, '/logs/agent'))
  const questionReply = firstString(
    cli['question-reply'],
    fileConfig.questionReply,
    process.env.KEIKO_BENCH_QUESTION_REPLY,
    DEFAULT_QUESTION_REPLY,
  )

  return {
    instruction,
    cwd,
    keikoRoot,
    dataRoot,
    logsDir,
    runTimeoutSec,
    questionReply,
    provider: {
      id: 'bench',
      name: 'Benchmark Provider',
      api,
      baseUrl,
      apiKey,
      modelId,
      thinking,
      thinkingMode,
      reasoningSummary,
      strictTools,
      promptCacheKeyMode,
      maxOutputTokens,
      contextWindow,
    },
  }
}

/** 分配一个本机回环空闲端口，避免容器内与任务自身服务端口冲突。 */
function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')))
        return
      }
      const { port } = address
      server.close((error) => {
        if (error) reject(error)
        else resolve(port)
      })
    })
  })
}

/**
 * 构造隔离的 Gateway 子进程环境变量：保留容器任务依赖的 PATH/语言环境，
 * 同时剥离评测控制变量与常见模型凭据，避免经 bash 工具暴露。
 */
function buildGatewayEnv() {
  const env = { ...process.env }
  const blockedExact = new Set([
    'KEIKO_GATEWAY_TOKEN',
    'KEIKO_GATEWAY_TOKEN_FILE',
    'KEIKO_HOME',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
  ])
  for (const key of Object.keys(env)) {
    if (blockedExact.has(key) || key.startsWith('KEIKO_BENCH_')) {
      delete env[key]
    }
  }
  return env
}

/** 对日志和落盘结果中的密钥执行基础脱敏。 */
function redactSecrets(text, secrets) {
  let output = String(text)
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join('[REDACTED]')
    }
  }
  return output
}

/**
 * 启动隔离的 Keiko Gateway 进程并等待 `/health` 就绪。
 * 支持完整服务包布局（`runtime/bin/node` + `app/dist/cli.js`）以及源码仓库布局兜底。
 */
async function startGateway(config, port, token, secrets) {
  const configDir = path.join(config.dataRoot, 'config')
  fs.mkdirSync(configDir, { recursive: true })
  const tokenFile = path.join(configDir, 'gateway-token')
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })

  const bundledNode = path.join(config.keikoRoot, 'runtime', 'bin', 'node')
  const nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath

  const cliCandidates = [
    path.join(config.keikoRoot, 'app', 'dist', 'cli.js'),
    path.join(config.keikoRoot, 'apps', 'gateway', 'dist', 'cli.js'),
  ]
  const cliEntry = cliCandidates.find((candidate) => fs.existsSync(candidate))
  if (!cliEntry) {
    throw new Error(`Keiko Gateway CLI entry not found under ${config.keikoRoot}`)
  }

  const rgCandidates = [
    path.join(config.keikoRoot, 'app', 'native-tools', 'ripgrep', 'rg'),
    path.join(config.keikoRoot, 'native-tools', 'ripgrep', 'rg'),
  ]
  const rgPath = rgCandidates.find((candidate) => fs.existsSync(candidate))

  const args = [
    cliEntry,
    'gateway',
    'run',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--data-root',
    config.dataRoot,
    '--token-file',
    tokenFile,
  ]
  if (rgPath) {
    args.push('--rg-path', rgPath)
  }

  const logPath = path.join(config.logsDir, 'keiko-gateway.log')
  const logStream = fs.createWriteStream(logPath, { flags: 'a' })
  const tailLines = []
  const recordLog = (chunk) => {
    const clean = redactSecrets(chunk.toString('utf8'), secrets)
    logStream.write(clean)
    for (const line of clean.split(/\r?\n/)) {
      if (!line.trim()) continue
      tailLines.push(line)
      if (tailLines.length > 40) tailLines.shift()
    }
  }

  const child = spawn(nodeBin, args, {
    cwd: config.cwd,
    env: buildGatewayEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', recordLog)
  child.stderr?.on('data', recordLog)

  let exitState = null
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exitState = { code, signal }
      resolve(exitState)
    })
    child.once('error', (error) => {
      exitState = { code: -1, signal: null, error }
      resolve(exitState)
    })
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (exitState) {
      await closeWriteStream(logStream)
      throw new Error(
        `Keiko Gateway exited before ready (code=${exitState.code}, signal=${exitState.signal}):\n${tailLines.join('\n')}`,
      )
    }
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (response.ok) {
        const payload = await response.json().catch(() => null)
        const ready = payload?.data?.ready === true || payload?.ready === true
        if (ready) {
          return {
            baseUrl,
            child,
            logPath,
            async stop() {
              if (!exitState && !child.killed) {
                child.kill('SIGTERM')
                await Promise.race([exitPromise, sleep(10_000)])
                if (!exitState) {
                  child.kill('SIGKILL')
                  await Promise.race([exitPromise, sleep(3_000)])
                }
              }
              await closeWriteStream(logStream)
            },
          }
        }
      }
    } catch {
      // Gateway 仍在监听准备中，短暂轮询重试。
    }
    await sleep(250)
  }

  child.kill('SIGKILL')
  await Promise.race([exitPromise, sleep(3_000)])
  await closeWriteStream(logStream)
  throw new Error(`Timed out waiting for Keiko Gateway readiness on ${baseUrl}:\n${tailLines.join('\n')}`)
}

/**
 * 封装 Keiko Gateway JSON HTTP 调用并校验统一 `{ code: 0, data, msg }` 包络。
 */
function createGatewayClient(baseUrl, token) {
  async function request(method, pathname, body, extraHeaders = {}) {
    const headers = {
      Authorization: `Bearer ${token}`,
      'X-Keiko-Client': 'benchmark-headless',
      ...extraHeaders,
    }
    let payload
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(30_000),
    })
    const parsed = await response.json().catch(() => null)
    if (!response.ok || !parsed || parsed.code !== 0) {
      const detail = parsed?.msg || `HTTP ${response.status}`
      const err = new Error(`Gateway ${method} ${pathname} failed (status=${response.status}, code=${parsed?.code ?? 'unknown'}): ${detail}`)
      err.status = response.status
      err.gatewayCode = parsed?.code
      throw err
    }
    return parsed.data
  }

  return {
    baseUrl,
    token,
    request,
  }
}

/** 按协议契约构造模型配置请求体，避免跨协议发送被 `SETTINGS_INVALID` 拒绝的字段。 */
function buildModelCreatePayload(provider) {
  const thinkingEnabled = provider.thinking !== 'off'
  const payload = {
    id: provider.modelId,
    name: provider.modelId,
    enabled: true,
    capabilities: ['tools'],
    maxOutputTokens: provider.maxOutputTokens,
    thinkingLevels: thinkingEnabled ? [...THINKING_LEVELS] : [],
  }
  if (thinkingEnabled) {
    payload.defaultThinkingLevel = provider.thinking
  }
  if (provider.contextWindow !== undefined) {
    payload.contextWindow = provider.contextWindow
  }
  if (provider.api === 'anthropic-messages' && provider.thinkingMode) {
    payload.thinkingMode = provider.thinkingMode
  }
  if (provider.api === 'openai-responses' && provider.reasoningSummary) {
    payload.reasoningSummary = provider.reasoningSummary
  }
  if (
    provider.strictTools !== undefined &&
    ['google-generative-ai', 'openai-responses', 'openai-chat-completions'].includes(provider.api)
  ) {
    payload.strictTools = provider.strictTools
  }
  if (
    provider.promptCacheKeyMode &&
    ['openai-responses', 'openai-chat-completions'].includes(provider.api)
  ) {
    payload.promptCacheKeyMode = provider.promptCacheKeyMode
  }
  return payload
}

/**
 * 订阅 Run SSE 事件流直至终态，期间自动答复 `question.requested`、兜底批准审批并记录结构化统计。
 */
async function consumeRunUntilTerminal(client, runId, config, secrets) {
  const eventsPath = path.join(config.logsDir, 'keiko-events.jsonl')
  const eventsStream = fs.createWriteStream(eventsPath, { flags: 'a' })

  const stats = {
    eventsCount: 0,
    maxModelTurn: 0,
    modelRequests: [],
    retries: 0,
    compactions: 0,
    compactionFailures: 0,
    questionsAnswered: 0,
    approvalsApproved: 0,
    toolCalls: new Map(),
    finalMessageText: null,
    terminalEvent: null,
    timedOutByRunner: false,
  }

  const answeredQuestionIds = new Set()
  const resolvedApprovalIds = new Set()
  let lastSeq = 0
  let finished = false
  let timeoutHandle = null
  const streamAbort = new AbortController()

  const handleQuestion = async (question) => {
    if (!question?.id || answeredQuestionIds.has(question.id)) return
    answeredQuestionIds.add(question.id)
    const answers = Array.isArray(question.questions)
      ? question.questions.map((item) => ({
          questionId: item.id,
          selectedOptionIds: [],
          text: config.questionReply,
        }))
      : []
    const payload = answers.length > 0 ? { action: 'answer', answers } : { action: 'skip' }
    try {
      await client.request(
        'POST',
        `/v1/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(question.id)}/answer`,
        payload,
      )
      stats.questionsAnswered += 1
    } catch (error) {
      console.error(`[keiko-headless] Failed to auto-answer question ${question.id}: ${error.message}`)
    }
  }

  const handleApproval = async (approvalId) => {
    if (!approvalId || resolvedApprovalIds.has(approvalId)) return
    resolvedApprovalIds.add(approvalId)
    try {
      await client.request(
        'POST',
        `/v1/approvals/${encodeURIComponent(approvalId)}/decision`,
        { decision: 'approve' },
      )
      stats.approvalsApproved += 1
    } catch (error) {
      console.error(`[keiko-headless] Failed to auto-approve ${approvalId}: ${error.message}`)
    }
  }

  const processEvent = (event) => {
    if (!event || typeof event !== 'object') return
    if (typeof event.seq === 'number' && event.seq <= lastSeq) return
    if (typeof event.seq === 'number') lastSeq = event.seq

    stats.eventsCount += 1
    eventsStream.write(`${redactSecrets(JSON.stringify(event), secrets)}\n`)

    const data = event.data ?? {}
    switch (event.type) {
      case 'model.request_started':
        if (typeof data.turn === 'number' && data.turn > stats.maxModelTurn) {
          stats.maxModelTurn = data.turn
        }
        break
      case 'model.request_finished':
        if (typeof data.turn === 'number' && data.turn > stats.maxModelTurn) {
          stats.maxModelTurn = data.turn
        }
        stats.modelRequests.push({
          modelAttemptId: data.modelAttemptId ?? null,
          turn: data.turn ?? null,
          requestDurationMs: data.requestDurationMs ?? null,
          firstTokenMs: data.firstTokenMs ?? null,
          generationDurationMs: data.generationDurationMs ?? null,
          finishReason: data.finishReason ?? null,
          errorCode: data.errorCode ?? null,
          outputTokens: data.outputTokens ?? null,
        })
        break
      case 'model.retry':
        if (data.phase === 'auto_retry_start' || data.phase === 'summarization_retry_attempt_start') {
          stats.retries += 1
        }
        break
      case 'context.compacted':
        stats.compactions += 1
        break
      case 'context.compaction_failed':
        stats.compactionFailures += 1
        break
      case 'tool.started':
        if (data.toolCallId) {
          stats.toolCalls.set(data.toolCallId, {
            toolCallId: data.toolCallId,
            parentToolCallId: data.parentToolCallId ?? null,
            name: data.name ?? 'unknown',
            status: 'running',
            errorCode: null,
            durationMs: null,
          })
        }
        break
      case 'tool.finished':
        if (data.toolCallId) {
          const existing = stats.toolCalls.get(data.toolCallId) ?? {
            toolCallId: data.toolCallId,
            parentToolCallId: data.parentToolCallId ?? null,
            name: 'unknown',
          }
          existing.status = data.status ?? existing.status
          existing.errorCode = data.errorCode ?? data.result?.errorCode ?? null
          existing.durationMs = data.durationMs ?? data.result?.durationMs ?? null
          stats.toolCalls.set(data.toolCallId, existing)
        }
        break
      case 'message.committed':
        if (data.message?.role === 'assistant' && typeof data.message?.content === 'string') {
          stats.finalMessageText = data.message.content
        }
        break
      case 'question.requested':
        if (data.question) {
          void handleQuestion(data.question)
        }
        break
      case 'approval.requested':
        if (data.approvalId) {
          void handleApproval(data.approvalId)
        }
        break
      case 'run.completed':
        if (typeof data.result === 'string') {
          stats.finalMessageText = data.result
        }
        stats.terminalEvent = event
        finished = true
        break
      case 'run.failed':
      case 'run.cancelled':
        stats.terminalEvent = event
        finished = true
        break
      default:
        break
    }
  }

  if (config.runTimeoutSec > 0) {
    timeoutHandle = setTimeout(() => {
      stats.timedOutByRunner = true
      void client.request('POST', `/v1/runs/${encodeURIComponent(runId)}/cancel`).catch(() => undefined)
      setTimeout(() => streamAbort.abort(), 15_000)
    }, config.runTimeoutSec * 1_000)
  }

  let reconnectFailures = 0
  try {
    while (!finished && !streamAbort.signal.aborted) {
      try {
        const response = await fetch(
          `${client.baseUrl}/v1/runs/${encodeURIComponent(runId)}/events?after=${lastSeq}`,
          {
            headers: {
              Authorization: `Bearer ${client.token}`,
              Accept: 'text/event-stream',
              'X-Keiko-Client': 'benchmark-headless',
            },
            signal: streamAbort.signal,
          },
        )
        if (!response.ok || !response.body) {
          throw new Error(`SSE connection failed with HTTP ${response.status}`)
        }
        reconnectFailures = 0
        await parseSseStream(response.body, (payloadText) => {
          try {
            processEvent(JSON.parse(payloadText))
          } catch {
            // 忽略非 JSON 心跳或注释片段。
          }
        })
      } catch (error) {
        if (streamAbort.signal.aborted || finished) break
        reconnectFailures += 1
        if (reconnectFailures > 10) {
          throw error
        }
        await sleep(Math.min(500 * reconnectFailures, 3_000))
      }

      if (!finished) {
        const state = await client.request('GET', `/v1/runs/${encodeURIComponent(runId)}`)
        if (state.pendingQuestion?.status === 'pending') {
          await handleQuestion(state.pendingQuestion)
        }
        if (state.pendingApproval?.status === 'pending') {
          await handleApproval(state.pendingApproval.id)
        }
        if (state.run && TERMINAL_RUN_STATUSES.has(state.run.status)) {
          finished = true
        }
      }
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    await closeWriteStream(eventsStream)
  }

  return stats
}

/** 增量解析标准 SSE 流，按空行分隔事件块并提取 `data:` 负载。 */
async function parseSseStream(readableStream, onData) {
  const reader = readableStream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines = []

  const flush = () => {
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n')
    dataLines = []
    if (payload.trim()) onData(payload)
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
      buffer = buffer.slice(newlineIndex + 1)
      if (line === '') {
        flush()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
      newlineIndex = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  if (buffer.startsWith('data:')) {
    dataLines.push(buffer.slice(5).trimStart())
  }
  flush()
}

/** 拉取 Run 关联的全部 Trace 与 Span，并汇总 Token 与缓存用量。 */
async function collectTelemetry(client, runId) {
  const traceSummaries = []
  let traceCursor
  while (true) {
    const query = new URLSearchParams({ limit: '50' })
    if (traceCursor) query.set('cursor', traceCursor)
    const page = await client.request('GET', `/v1/runs/${encodeURIComponent(runId)}/traces?${query}`)
    if (Array.isArray(page.traces)) {
      traceSummaries.push(...page.traces)
    }
    if (!page.nextCursor) break
    traceCursor = page.nextCursor
  }

  const spansByKey = new Map()
  for (const trace of traceSummaries) {
    let spanCursor
    while (true) {
      const query = new URLSearchParams({ runId, limit: '200' })
      if (spanCursor) query.set('cursor', spanCursor)
      const page = await client.request('GET', `/v1/system/traces/${encodeURIComponent(trace.traceId)}?${query}`)
      for (const span of page.spans ?? []) {
        const key = `${span.context?.traceId ?? trace.traceId}:${span.context?.spanId ?? ''}`
        if (!spansByKey.has(key)) spansByKey.set(key, span)
      }
      if (!page.nextCursor) break
      spanCursor = page.nextCursor
    }
  }

  const spans = [...spansByKey.values()]
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let totalTokens = 0
  let usageSpanCount = 0
  let modelRequestSpans = 0
  let compactionSpans = 0

  for (const span of spans) {
    if (span.name !== 'keiko.model.request' && span.name !== 'keiko.model.compaction') continue
    if (span.name === 'keiko.model.request') modelRequestSpans += 1
    if (span.name === 'keiko.model.compaction') compactionSpans += 1
    const attrs = span.attributes ?? {}
    const spanInput = asFiniteNumber(attrs['gen_ai.usage.input_tokens'])
    const spanOutput = asFiniteNumber(attrs['gen_ai.usage.output_tokens'])
    const spanCacheRead = asFiniteNumber(attrs['keiko.model.cache_read_tokens'])
    const spanCacheWrite = asFiniteNumber(attrs['keiko.model.cache_write_tokens'])
    const spanTotal = asFiniteNumber(attrs['keiko.model.total_tokens'])

    if (spanInput !== null || spanOutput !== null || spanTotal !== null) {
      usageSpanCount += 1
      inputTokens += spanInput ?? 0
      outputTokens += spanOutput ?? 0
      cacheReadTokens += spanCacheRead ?? 0
      cacheWriteTokens += spanCacheWrite ?? 0
      totalTokens += spanTotal ?? ((spanInput ?? 0) + (spanOutput ?? 0))
    }
  }

  return {
    traceCount: traceSummaries.length,
    spanCount: spans.length,
    modelRequestSpans,
    compactionSpans,
    usage: {
      usageSpanCount,
      inputTokens: usageSpanCount > 0 ? inputTokens : null,
      outputTokens: usageSpanCount > 0 ? outputTokens : null,
      cacheReadTokens: usageSpanCount > 0 ? cacheReadTokens : null,
      cacheWriteTokens: usageSpanCount > 0 ? cacheWriteTokens : null,
      totalTokens: usageSpanCount > 0 ? totalTokens : null,
      cacheHitRate: usageSpanCount > 0 && inputTokens > 0 ? cacheReadTokens / inputTokens : null,
    },
    spans,
  }
}

/** 汇总工具调用总数、失败率及按工具名的细粒度统计。 */
function summarizeToolCalls(toolCallsMap) {
  const byTool = {}
  let total = 0
  let failed = 0
  let totalDurationMs = 0

  for (const item of toolCallsMap.values()) {
    total += 1
    const isFailed = item.status !== 'succeeded'
    if (isFailed) failed += 1
    if (typeof item.durationMs === 'number') totalDurationMs += item.durationMs

    if (!byTool[item.name]) {
      byTool[item.name] = { calls: 0, failed: 0, totalDurationMs: 0, errorCodes: {} }
    }
    byTool[item.name].calls += 1
    if (isFailed) {
      byTool[item.name].failed += 1
      const code = item.errorCode ?? 'UNKNOWN'
      byTool[item.name].errorCodes[code] = (byTool[item.name].errorCodes[code] ?? 0) + 1
    }
    if (typeof item.durationMs === 'number') {
      byTool[item.name].totalDurationMs += item.durationMs
    }
  }

  return {
    total,
    failed,
    failureRate: total > 0 ? failed / total : 0,
    totalDurationMs,
    byTool,
  }
}

/** 落盘结构化结果文件，保证即使中途失败也能供 Harbor 与汇总脚本消费。 */
function writeJsonFile(filePath, value, secrets) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const text = redactSecrets(JSON.stringify(value, null, 2), secrets)
  fs.writeFileSync(filePath, `${text}\n`, 'utf8')
}

async function main() {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  let config
  let secrets = []
  let gateway = null

  const result = {
    schemaVersion: 1,
    startedAt,
    finishedAt: null,
    durationMs: null,
    cwd: null,
    provider: null,
    agentId: null,
    sessionId: null,
    runId: null,
    runStatus: 'runner_error',
    errorReason: null,
    errorDetails: null,
    timedOutByRunner: false,
    runnerError: null,
    modelTurns: 0,
    retries: 0,
    compactions: 0,
    compactionFailures: 0,
    questionsAnswered: 0,
    approvalsApproved: 0,
    eventsCount: 0,
    usage: {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      cacheHitRate: null,
    },
    performance: {
      averageFirstTokenMs: null,
      tokensPerSecond: null,
      modelCalls: null,
    },
    tools: {
      total: 0,
      failed: 0,
      failureRate: 0,
      totalDurationMs: 0,
      byTool: {},
    },
    finalMessagePreview: null,
  }

  let exitCode = 1
  try {
    config = loadExecutionConfig(process.argv.slice(2))
    secrets = [config.provider.apiKey]
    fs.mkdirSync(config.logsDir, { recursive: true })

    result.cwd = config.cwd
    result.provider = {
      api: config.provider.api,
      baseUrl: config.provider.baseUrl,
      modelId: config.provider.modelId,
      thinking: config.provider.thinking,
      thinkingMode: config.provider.thinkingMode ?? null,
      maxOutputTokens: config.provider.maxOutputTokens,
      contextWindow: config.provider.contextWindow ?? null,
    }

    const port = await allocateLoopbackPort()
    const gatewayToken = crypto.randomBytes(24).toString('hex')
    secrets.push(gatewayToken)

    gateway = await startGateway(config, port, gatewayToken, secrets)
    const client = createGatewayClient(gateway.baseUrl, gatewayToken)

    await client.request('POST', '/v1/model-providers', {
      id: config.provider.id,
      name: config.provider.name,
      api: config.provider.api,
      baseUrl: config.provider.baseUrl,
      enabled: true,
      apiKey: config.provider.apiKey,
    })

    await client.request(
      'POST',
      `/v1/model-providers/${encodeURIComponent(config.provider.id)}/models`,
      buildModelCreatePayload(config.provider),
    )

    const compositeModelId = `${config.provider.id}/${config.provider.modelId}`
    const agentList = await client.request('GET', '/v1/agents')
    const agentId = agentList.defaultAgentId || agentList.agents?.[0]?.id || 'main'
    result.agentId = agentId

    const matchedAgent = Array.isArray(agentList.agents)
      ? agentList.agents.find((item) => item.id === agentId)
      : null
    let agentRevision = matchedAgent?.revision ?? null
    if (!agentRevision) {
      const detail = await client
        .request('GET', `/v1/agents/${encodeURIComponent(agentId)}`)
        .catch(() => null)
      agentRevision = detail?.agent?.revision ?? null
    }

    const bindModelHeaders = agentRevision ? { 'If-Match': `"${agentRevision}"` } : {}
    const boundModel = await client.request(
      'PUT',
      `/v1/agents/${encodeURIComponent(agentId)}/model`,
      { modelId: compositeModelId },
      bindModelHeaders,
    )
    if (boundModel?.agent?.revision) {
      agentRevision = boundModel.agent.revision
    }

    const accessModeHeaders = agentRevision ? { 'If-Match': `"${agentRevision}"` } : {}
    await client.request(
      'PUT',
      `/v1/agents/${encodeURIComponent(agentId)}/access-mode`,
      { accessMode: 'full' },
      accessModeHeaders,
    )

    const sessionResponse = await client.request('POST', '/v1/sessions', {
      agentId,
      workDirectory: config.cwd,
      modelId: compositeModelId,
      thinkingLevel: config.provider.thinking === 'off' ? null : config.provider.thinking,
      permissionMode: 'full',
      // 预设非空标题，避免首轮完成后触发额外的后台标题生成模型请求。
      title: 'benchmark-task',
    })
    const sessionId = sessionResponse.session.id
    result.sessionId = sessionId

    const startResponse = await client.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/runs`,
      { input: config.instruction },
      { 'Idempotency-Key': crypto.randomUUID() },
    )
    const runId = startResponse.run.runId
    result.runId = runId

    const streamStats = await consumeRunUntilTerminal(client, runId, config, secrets)
    // 等待末尾 Span 异步落盘/合并收口，降低采样缺失概率。
    await sleep(300)

    const finalRunState = await client.request('GET', `/v1/runs/${encodeURIComponent(runId)}`)
    const run = finalRunState.run
    result.runStatus = run?.status ?? (TERMINAL_EVENT_TYPES.has(streamStats.terminalEvent?.type) ? streamStats.terminalEvent.type.slice(4) : 'unknown')
    result.errorReason = run?.errorReason ?? streamStats.terminalEvent?.data?.errorReason ?? null
    result.errorDetails = run?.errorDetails ?? streamStats.terminalEvent?.data?.errorDetails ?? null
    result.timedOutByRunner = streamStats.timedOutByRunner
    result.modelTurns = Math.max(run?.modelTurns ?? 0, streamStats.maxModelTurn)
    result.retries = streamStats.retries
    result.compactions = streamStats.compactions
    result.compactionFailures = streamStats.compactionFailures
    result.questionsAnswered = streamStats.questionsAnswered
    result.approvalsApproved = streamStats.approvalsApproved
    result.eventsCount = streamStats.eventsCount
    result.tools = summarizeToolCalls(streamStats.toolCalls)
    if (typeof streamStats.finalMessageText === 'string') {
      result.finalMessagePreview = streamStats.finalMessageText.slice(0, 2000)
    }

    const conversation = await client
      .request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/conversation?limit=5`)
      .catch(() => null)
    const telemetry = await collectTelemetry(client, runId).catch(() => null)

    if (telemetry) {
      result.usage = {
        inputTokens: telemetry.usage.inputTokens,
        outputTokens: telemetry.usage.outputTokens,
        cacheReadTokens: telemetry.usage.cacheReadTokens,
        cacheWriteTokens: telemetry.usage.cacheWriteTokens,
        totalTokens: telemetry.usage.totalTokens,
        cacheHitRate: telemetry.usage.cacheHitRate,
      }
      writeJsonFile(path.join(config.logsDir, 'keiko-traces.json'), telemetry, secrets)
    }

    if (conversation?.performance) {
      result.performance.averageFirstTokenMs = conversation.performance.averageFirstTokenMs ?? null
      result.performance.tokensPerSecond = conversation.performance.tokensPerSecond ?? null
    }
    if (conversation?.contextUsage) {
      result.performance.modelCalls = conversation.contextUsage.modelCalls ?? null
      if (result.usage.inputTokens === null && conversation.contextUsage.totalInputTokens !== null) {
        result.usage.inputTokens = conversation.contextUsage.totalInputTokens
      }
      if (result.usage.cacheReadTokens === null && conversation.contextUsage.totalCacheReadTokens !== null) {
        result.usage.cacheReadTokens = conversation.contextUsage.totalCacheReadTokens
      }
      if (
        result.usage.cacheHitRate === null &&
        typeof result.usage.inputTokens === 'number' &&
        result.usage.inputTokens > 0 &&
        typeof result.usage.cacheReadTokens === 'number'
      ) {
        result.usage.cacheHitRate = result.usage.cacheReadTokens / result.usage.inputTokens
      }
    }

    // 0: 正常完成；2: Gateway 已完整执行但 Run 以 failed/cancelled 结束（仍交由 Harbor Verifier 判分）。
    exitCode = result.runStatus === 'completed' ? 0 : 2
  } catch (error) {
    result.runnerError = redactSecrets(error instanceof Error ? error.stack || error.message : String(error), secrets)
    console.error(`[keiko-headless] Fatal error: ${result.runnerError}`)
    exitCode = 1
  } finally {
    if (gateway) {
      await gateway.stop().catch(() => undefined)
    }
    result.finishedAt = new Date().toISOString()
    result.durationMs = Date.now() - startedMs
    const logsDir = config?.logsDir ?? process.env.KEIKO_BENCH_LOGS_DIR ?? '/logs/agent'
    try {
      writeJsonFile(path.join(logsDir, 'keiko-result.json'), result, secrets)
    } catch (writeError) {
      console.error(`[keiko-headless] Failed to write keiko-result.json: ${writeError.message}`)
    }
  }

  console.log(
    JSON.stringify({
      runStatus: result.runStatus,
      errorReason: result.errorReason,
      modelTurns: result.modelTurns,
      durationMs: result.durationMs,
      usage: result.usage,
      performance: result.performance,
    }),
  )
  process.exit(exitCode)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

function optionalString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

function optionalBoolean(...values) {
  for (const value of values) {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true' || normalized === '1') return true
      if (normalized === 'false' || normalized === '0') return false
    }
  }
  return undefined
}

function parsePositiveInt(value, name) {
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${value}`)
  }
  return num
}

function optionalPositiveInt(value, name) {
  if (value === undefined) return undefined
  return parsePositiveInt(value, name)
}

function optionalNonNegativeInt(value, name) {
  if (value === undefined) return undefined
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`${name} must be a non-negative integer, got: ${value}`)
  }
  return num
}

function asFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function closeWriteStream(stream) {
  return new Promise((resolve) => {
    stream.end(() => resolve())
  })
}

await main()
