import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROMPTFOO_DIR = path.dirname(fileURLToPath(import.meta.url))
const BENCH_ROOT = path.resolve(PROMPTFOO_DIR, '..')
const HEADLESS_SCRIPT = path.join(BENCH_ROOT, 'harbor', 'keiko-headless.mjs')
const BUNDLE_CACHE_DIR = path.join(PROMPTFOO_DIR, '.cache', 'bundles')

/**
 * 计算文件 SHA256 前 12 位，用作服务包本地解压缓存键。
 * @param {string} filePath 归档路径
 */
function shortSha256(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex').slice(0, 12)
}

/**
 * 解析 Keiko 运行时根目录：
 * 优先级：config.keikoRoot / KEIKO_ROOT → config.bundlePath / KEIKO_BENCH_BUNDLE（自动解压缓存）→ KEIKO_REPO。
 * @param {Record<string, unknown>} config Provider 配置
 * @returns {{ keikoRoot: string, nodeBin: string }}
 */
function resolveKeikoRuntime(config) {
  const explicitRoot = config.keikoRoot || process.env.KEIKO_ROOT
  if (explicitRoot) {
    const resolved = path.resolve(String(explicitRoot))
    const bundledNode = path.join(resolved, 'runtime', 'bin', 'node')
    return {
      keikoRoot: resolved,
      nodeBin: fs.existsSync(bundledNode) ? bundledNode : process.execPath,
    }
  }

  const bundleRaw = config.bundlePath || process.env.KEIKO_BENCH_BUNDLE
  if (bundleRaw) {
    const bundlePath = path.resolve(String(bundleRaw))
    if (!fs.existsSync(bundlePath)) {
      throw new Error(`KEIKO_BENCH_BUNDLE does not exist: ${bundlePath}`)
    }
    const cacheKey = `${path.basename(bundlePath, '.tar.gz')}-${shortSha256(bundlePath)}`
    const extractDir = path.join(BUNDLE_CACHE_DIR, cacheKey)
    const markerFile = path.join(extractDir, '.extracted.ok')
    if (!fs.existsSync(markerFile)) {
      fs.mkdirSync(BUNDLE_CACHE_DIR, { recursive: true })
      const tmpDir = `${extractDir}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      fs.mkdirSync(tmpDir, { recursive: true })
      try {
        execFileSync('tar', ['-xzf', bundlePath, '-C', tmpDir], { stdio: 'pipe' })
        fs.writeFileSync(path.join(tmpDir, '.extracted.ok'), `${new Date().toISOString()}\n`, 'utf8')
        try {
          fs.renameSync(tmpDir, extractDir)
        } catch {
          // 并发下若另一用例已完成原子替换则复用目标目录。
          if (!fs.existsSync(markerFile)) {
            fs.rmSync(extractDir, { recursive: true, force: true })
            fs.renameSync(tmpDir, extractDir)
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    }
    const bundledNode = path.join(extractDir, 'runtime', 'bin', 'node')
    return {
      keikoRoot: extractDir,
      nodeBin: fs.existsSync(bundledNode) ? bundledNode : process.execPath,
    }
  }

  const keikoRepo = config.keikoRepo || process.env.KEIKO_REPO
  if (keikoRepo) {
    const resolved = path.resolve(String(keikoRepo))
    const cliEntry = path.join(resolved, 'apps', 'gateway', 'dist', 'cli.js')
    if (!fs.existsSync(cliEntry)) {
      throw new Error(
        `KEIKO_REPO gateway build output not found at ${cliEntry}. Run pnpm build:source or set KEIKO_BENCH_BUNDLE.`,
      )
    }
    return {
      keikoRoot: resolved,
      nodeBin: process.execPath,
    }
  }

  throw new Error(
    'Keiko runtime not configured. Set KEIKO_BENCH_BUNDLE (tar.gz), KEIKO_ROOT (unpacked dir), or KEIKO_REPO (built source repo).',
  )
}

/**
 * 在子进程中调用 `harbor/keiko-headless.mjs` 执行单次无头任务。
 */
function runHeadlessProcess(nodeBin, inputFile, logFile) {
  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(logFile, { flags: 'a' })
    const child = spawn(nodeBin, [HEADLESS_SCRIPT, '--input-file', inputFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })

    let stderrTail = ''
    child.stdout?.on('data', (chunk) => logStream.write(chunk))
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      logStream.write(text)
      stderrTail = `${stderrTail}${text}`.slice(-2000)
    })

    child.once('error', (error) => {
      logStream.end(() => resolve({ exitCode: -1, stderrTail: error.message }))
    })
    child.once('exit', (code) => {
      logStream.end(() => resolve({ exitCode: code ?? 1, stderrTail }))
    })
  })
}

/**
 * Promptfoo 自定义 Provider：为每个用例准备独立工作区与隔离数据目录，
 * 复用 `harbor/keiko-headless.mjs` 驱动真实 Keiko Gateway 完成任务并返回结构化指标。
 */
export default class KeikoPromptfooProvider {
  /**
   * @param {{ id?: string, label?: string, config?: Record<string, unknown> }} options
   */
  constructor(options = {}) {
    this.config = options.config || {}
    const thinking = this.config.thinking || process.env.KEIKO_BENCH_THINKING || 'high'
    const modelId = this.config.modelId || process.env.KEIKO_BENCH_MODEL_ID || 'default'
    this.label = options.label || `keiko-${modelId}-${thinking}`
    // 当多个 provider 复用同一文件脚本时，必须返回唯一 id 避免 Web UI 标签冲突。
    this.providerId = options.label || `keiko:${modelId}:${thinking}`
  }

  id() {
    return this.providerId
  }

  /**
   * 执行单个 Promptfoo 测试用例。
   * @param {string} prompt 任务指令
   * @param {{ vars?: Record<string, unknown>, test?: Record<string, unknown> }} [context]
   */
  async callApi(prompt, context = {}) {
    const vars = context?.vars ?? {}
    const apiKey = String(this.config.apiKey || process.env.KEIKO_BENCH_API_KEY || '').trim()
    if (!apiKey) {
      return {
        output: '',
        error: 'KEIKO_BENCH_API_KEY is required (configure it in harbor/.env or environment).',
      }
    }

    let runtime
    try {
      runtime = resolveKeikoRuntime(this.config)
    } catch (error) {
      return {
        output: '',
        error: error instanceof Error ? error.message : String(error),
      }
    }

    const runsEnv = process.env.KEIKO_BENCH_RUNS_DIR || 'runs'
    const runsRoot = path.isAbsolute(runsEnv) ? runsEnv : path.join(BENCH_ROOT, runsEnv)
    const caseName = String(vars.caseId || context?.test?.description || 'case')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .slice(0, 40)
    const labelSlug = String(this.label).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32)
    const uniqueId = `${new Date().toISOString().replace(/[:.]/g, '-')}_${caseName}_${labelSlug}_${crypto.randomBytes(3).toString('hex')}`

    const caseDir = path.join(runsRoot, 'promptfoo', uniqueId)
    const workspaceDir = path.join(caseDir, 'workspace')
    const dataRoot = path.join(caseDir, 'data')
    const logsDir = path.join(caseDir, 'logs')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.mkdirSync(dataRoot, { recursive: true })
    fs.mkdirSync(logsDir, { recursive: true })

    if (typeof vars.fixture === 'string' && vars.fixture.trim()) {
      const fixtureDir = path.resolve(PROMPTFOO_DIR, 'fixtures', vars.fixture.trim())
      if (!fs.existsSync(fixtureDir)) {
        return {
          output: '',
          error: `Fixture directory not found: ${fixtureDir}`,
        }
      }
      fs.cpSync(fixtureDir, workspaceDir, { recursive: true })
    }

    const providerPayload = {
      api: String(this.config.api || process.env.KEIKO_BENCH_API || 'openai-chat-completions'),
      baseUrl: String(this.config.baseUrl || process.env.KEIKO_BENCH_BASE_URL || 'https://api.deepseek.com'),
      apiKey,
      modelId: String(this.config.modelId || process.env.KEIKO_BENCH_MODEL_ID || 'deepseek-flash'),
      thinking: String(this.config.thinking || process.env.KEIKO_BENCH_THINKING || 'high'),
      maxOutputTokens: Number(
        this.config.maxOutputTokens || process.env.KEIKO_BENCH_MAX_OUTPUT_TOKENS || 32768,
      ),
    }

    const optionalFields = [
      ['thinkingMode', 'KEIKO_BENCH_THINKING_MODE'],
      ['reasoningSummary', 'KEIKO_BENCH_REASONING_SUMMARY'],
      ['promptCacheKeyMode', 'KEIKO_BENCH_PROMPT_CACHE_KEY_MODE'],
    ]
    for (const [key, envKey] of optionalFields) {
      const val = this.config[key] ?? process.env[envKey]
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        providerPayload[key] = String(val).trim()
      }
    }

    const contextWindowRaw = this.config.contextWindow ?? process.env.KEIKO_BENCH_CONTEXT_WINDOW
    if (contextWindowRaw !== undefined && contextWindowRaw !== null && String(contextWindowRaw).trim() !== '') {
      providerPayload.contextWindow = Number(contextWindowRaw)
    }

    const strictToolsRaw = this.config.strictTools ?? process.env.KEIKO_BENCH_STRICT_TOOLS
    if (strictToolsRaw !== undefined && strictToolsRaw !== null && String(strictToolsRaw).trim() !== '') {
      providerPayload.strictTools = strictToolsRaw === true || String(strictToolsRaw).toLowerCase() === 'true'
    }

    const runTimeoutSec = Number(
      vars.timeoutSec ?? this.config.runTimeoutSec ?? process.env.KEIKO_BENCH_RUN_TIMEOUT_SEC ?? 240,
    )

    const inputFile = path.join(caseDir, 'run-input.json')
    fs.writeFileSync(
      inputFile,
      JSON.stringify(
        {
          instruction: prompt,
          cwd: workspaceDir,
          keikoRoot: runtime.keikoRoot,
          dataRoot,
          logsDir,
          runTimeoutSec,
          provider: providerPayload,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )

    const headlessLog = path.join(logsDir, 'keiko-headless.log')
    const { exitCode, stderrTail } = await runHeadlessProcess(runtime.nodeBin, inputFile, headlessLog)

    const resultPath = path.join(logsDir, 'keiko-result.json')
    let keikoResult = null
    if (fs.existsSync(resultPath)) {
      try {
        keikoResult = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      } catch {
        keikoResult = null
      }
    }

    const usage = keikoResult?.usage ?? {}
    const perf = keikoResult?.performance ?? {}
    const tools = keikoResult?.tools ?? {}
    const metadata = {
      caseDir,
      workspaceDir,
      logsDir,
      exitCode,
      runStatus: keikoResult?.runStatus ?? 'runner_error',
      errorReason: keikoResult?.errorReason ?? null,
      runnerError: keikoResult?.runnerError ?? null,
      modelTurns: keikoResult?.modelTurns ?? 0,
      durationMs: keikoResult?.durationMs ?? null,
      retries: keikoResult?.retries ?? 0,
      compactions: keikoResult?.compactions ?? 0,
      questionsAnswered: keikoResult?.questionsAnswered ?? 0,
      cacheHitRate: usage.cacheHitRate ?? null,
      averageFirstTokenMs: perf.averageFirstTokenMs ?? null,
      tokensPerSecond: perf.tokensPerSecond ?? null,
      tools,
      provider: {
        api: providerPayload.api,
        modelId: providerPayload.modelId,
        thinking: providerPayload.thinking,
      },
    }

    const tokenUsage = {
      prompt: typeof usage.inputTokens === 'number' ? usage.inputTokens : 0,
      completion: typeof usage.outputTokens === 'number' ? usage.outputTokens : 0,
      total: typeof usage.totalTokens === 'number' ? usage.totalTokens : 0,
      cached: typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0,
    }

    if (exitCode !== 0 && exitCode !== 2) {
      return {
        output: keikoResult?.finalMessagePreview || '',
        error: keikoResult?.runnerError || stderrTail || `keiko-headless exited with code ${exitCode}`,
        tokenUsage,
        metadata,
      }
    }

    const output =
      keikoResult?.finalMessagePreview ||
      `[runStatus=${metadata.runStatus}${metadata.errorReason ? `, reason=${metadata.errorReason}` : ''}]`

    return {
      output,
      tokenUsage,
      metadata,
    }
  }
}
