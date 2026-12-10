#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 解析命令行参数。
 * @param {string[]} argv 命令行参数（不含 node 与脚本路径）
 * @returns {{ cacheDir: string, taskFilter: string | null, limit: number | null, listOnly: boolean, forcePull: boolean }}
 */
function parseArgs(argv) {
  const defaultCacheDir = path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    'harbor',
  )
  const options = {
    cacheDir: defaultCacheDir,
    taskFilter: null,
    limit: null,
    listOnly: false,
    forcePull: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--cache-dir') {
      options.cacheDir = path.resolve(argv[++index] || '')
    } else if (arg === '--task' || arg === '--task-name') {
      options.taskFilter = argv[++index] || null
    } else if (arg === '--n-tasks' || arg === '--limit') {
      const raw = Number(argv[++index])
      if (!Number.isSafeInteger(raw) || raw <= 0) {
        throw new Error(`Invalid --n-tasks value: ${raw}`)
      }
      options.limit = raw
    } else if (arg === '--list') {
      options.listOnly = true
    } else if (arg === '--force') {
      options.forcePull = true
    } else if (arg === '-h' || arg === '--help') {
      printUsage()
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return options
}

function printUsage() {
  console.log(`Keiko Benchmark Image Pre-puller (with native Docker progress bar)

Usage:
  bash harbor/run.sh prepull [--list] [--task <substr>] [--n-tasks <N>] [--force] [--cache-dir <dir>]

Options:
  --list               仅列出已缓存题目、镜像名与本机是否已拉取，不执行 docker pull
  --task <substr>      按题目名称子串过滤（如 --task vllm）
  --n-tasks <N>        仅处理前 N 个匹配题目
  --force              即使本机已有镜像也强制重新 docker pull
  --cache-dir <dir>    自定义 Harbor 缓存目录（默认 ~/.cache/harbor）
`)
}

/**
 * 递归扫描 Harbor 缓存目录中的 `task.toml`，提取题目名称、预构建镜像名或 Dockerfile 位置。
 * @param {string} rootDir Harbor 缓存根目录
 * @returns {Array<{ taskName: string, taskDir: string, image: string | null, hasDockerfile: boolean }>}
 */
function discoverCachedTasks(rootDir) {
  if (!fs.existsSync(rootDir)) return []
  const byName = new Map()

  function visit(currentDir, depth) {
    if (depth > 7) return
    let entries
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    const hasTaskToml = entries.some((entry) => entry.isFile() && entry.name === 'task.toml')
    if (hasTaskToml) {
      const tomlPath = path.join(currentDir, 'task.toml')
      const content = fs.readFileSync(tomlPath, 'utf8')
      const images = extractDockerImages(content)
      const hasDockerfile =
        fs.existsSync(path.join(currentDir, 'environment', 'Dockerfile')) ||
        fs.existsSync(path.join(currentDir, 'Dockerfile'))
      const taskName = resolveTaskName(currentDir)
      const stat = fs.statSync(tomlPath)
      const existing = byName.get(taskName)
      if (!existing || stat.mtimeMs > existing.mtimeMs) {
        byName.set(taskName, {
          taskName,
          taskDir: currentDir,
          images,
          hasDockerfile,
          mtimeMs: stat.mtimeMs,
        })
      }
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      visit(path.join(currentDir, entry.name), depth + 1)
    }
  }

  visit(rootDir, 0)
  return [...byName.values()]
    .sort((a, b) => a.taskName.localeCompare(b.taskName))
    .map(({ mtimeMs: _mtime, ...rest }) => rest)
}

/**
 * 从缓存目录路径推导题目名：Harbor 0.28+ 会将任务存放在 `<task-name>/<hash-or-version>/task.toml`，
 * 若叶目录为十六进制哈希或版本号，则取上一级父目录作为题名。
 */
function resolveTaskName(taskDir) {
  const leaf = path.basename(taskDir)
  if (/^[a-f0-9]{12,64}$/i.test(leaf) || /^v?\d+\.\d+(?:\.\d+)?(?:[-+].+)?$/.test(leaf)) {
    const parent = path.basename(path.dirname(taskDir))
    if (parent && parent !== 'tasks' && parent !== 'packages' && parent !== 'harbor') {
      return parent
    }
  }
  return leaf
}

/** 从 `task.toml` 提取全部去重后的预构建镜像（覆盖 `[environment]` 与 `[verifier]` 区块）。 */
function extractDockerImages(tomlText) {
  const lines = tomlText.split(/\r?\n/)
  const ordered = []
  const seen = new Set()

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const match = line.match(/^(?:docker_image|image)\s*=\s*["']([^"']+)["']/)
    if (!match) continue
    const image = match[1].trim()
    if (image && !seen.has(image)) {
      seen.add(image)
      ordered.push(image)
    }
  }
  return ordered
}

/** 读取本机已存在的 Docker 镜像（`repo:tag` 与 `repo@digest` 集合），便于跳过重复拉取。 */
function getLocalDockerImages() {
  const local = new Set()
  try {
    const out = execFileSync(
      'docker',
      ['images', '--digests', '--format', '{{.Repository}}:{{.Tag}}\t{{.Repository}}@{{.Digest}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    for (const line of out.split(/\r?\n/)) {
      const [repoTag, repoDigest] = line.split('\t')
      if (repoTag && !repoTag.includes('<none>')) local.add(repoTag.trim())
      if (repoDigest && !repoDigest.includes('<none>')) local.add(repoDigest.trim())
    }
  } catch {
    // 忽略探测失败，后续交由 docker pull 直接执行并报具体错误。
  }
  return local
}

/** 判断镜像是否已存在于本机 Docker（兼容 `repo:tag`、`repo@sha256:...` 与 `repo:tag@sha256:...` 三种写法）。 */
function isImagePresentLocally(image, localImages) {
  const normalized = image.replace(/^docker\.io\//, '')
  if (localImages.has(image) || localImages.has(normalized)) return true

  const atIndex = normalized.indexOf('@')
  if (atIndex !== -1) {
    const beforeAt = normalized.slice(0, atIndex)
    const digest = normalized.slice(atIndex + 1)
    const lastSlash = beforeAt.lastIndexOf('/')
    const lastColon = beforeAt.lastIndexOf(':')
    const repoOnly = lastColon > lastSlash ? beforeAt.slice(0, lastColon) : beforeAt
    if (localImages.has(`${repoOnly}@${digest}`) || localImages.has(`docker.io/${repoOnly}@${digest}`)) {
      return true
    }
    if (localImages.has(beforeAt) || localImages.has(`docker.io/${beforeAt}`)) {
      return true
    }
  }

  if (!normalized.includes(':') && !normalized.includes('@')) {
    if (localImages.has(`${normalized}:latest`) || localImages.has(`docker.io/${normalized}:latest`)) {
      return true
    }
  }
  return false
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  let tasks = discoverCachedTasks(options.cacheDir)

  if (tasks.length === 0) {
    console.error(`[keiko-bench] 未在 ${options.cacheDir} 找到已缓存的 Harbor 题目（task.toml）。`)
    console.error('[keiko-bench] 请先执行一次 `harbor datasets download <dataset>` 或运行一次 `bash harbor/run.sh smoke` 触发数据集缓存。')
    process.exit(1)
  }

  if (options.taskFilter) {
    const needle = options.taskFilter.toLowerCase()
    tasks = tasks.filter(
      (item) =>
        item.taskName.toLowerCase().includes(needle) ||
        item.images.some((img) => img.toLowerCase().includes(needle)),
    )
  }
  if (options.limit !== null) {
    tasks = tasks.slice(0, options.limit)
  }

  if (tasks.length === 0) {
    console.error(`[keiko-bench] 没有匹配过滤条件的题目（--task ${options.taskFilter}）。`)
    process.exit(1)
  }

  const localImages = getLocalDockerImages()

  if (options.listOnly) {
    let cachedCount = 0
    let needPullCount = 0
    let buildOnlyCount = 0
    console.log(`[keiko-bench] Cache dir: ${options.cacheDir} (${tasks.length} task(s))`)
    console.log('')
    for (const item of tasks) {
      if (item.images.length === 0) {
        buildOnlyCount += 1
        const tag = item.hasDockerfile ? 'BUILD_ONLY' : 'NO_IMAGE'
        console.log(`  [${tag.padEnd(10)}] ${item.taskName}`)
      } else {
        for (const img of item.images) {
          const present = isImagePresentLocally(img, localImages)
          if (present) cachedCount += 1
          else needPullCount += 1
          const tag = present ? 'CACHED' : 'NEED_PULL'
          console.log(`  [${tag.padEnd(10)}] ${item.taskName}  ->  ${img}`)
        }
      }
    }
    console.log('')
    console.log(
      `Summary: tasks=${tasks.length}, cached_images=${cachedCount}, need_pull=${needPullCount}, build_only=${buildOnlyCount}`,
    )
    return
  }

  const pullTargets = []
  const buildOnlyTasks = []
  let skippedCount = 0

  for (const item of tasks) {
    if (item.images.length === 0) {
      buildOnlyTasks.push(item)
      continue
    }
    for (const img of item.images) {
      if (!options.forcePull && isImagePresentLocally(img, localImages)) {
        skippedCount += 1
        continue
      }
      pullTargets.push({ taskName: item.taskName, image: img })
    }
  }

  console.log(
    `[keiko-bench] Found ${tasks.length} task(s): to_pull=${pullTargets.length}, already_cached=${skippedCount}, build_only=${buildOnlyTasks.length}`,
  )
  if (buildOnlyTasks.length > 0) {
    console.log(
      `[keiko-bench] Note: ${buildOnlyTasks.length} task(s) have no prebuilt docker_image and will be built locally by Harbor (e.g. ${buildOnlyTasks
        .slice(0, 3)
        .map((t) => t.taskName)
        .join(', ')}).`,
    )
  }

  let pulled = 0
  const failed = []

  for (let i = 0; i < pullTargets.length; i += 1) {
    const item = pullTargets[i]
    console.log(`\n[${i + 1}/${pullTargets.length}] Pulling image for ${item.taskName}: ${item.image}`)
    const res = spawnSync('docker', ['pull', item.image], { stdio: 'inherit' })
    if (res.status === 0) {
      pulled += 1
    } else {
      failed.push(item)
      console.error(`[keiko-bench] Failed to pull ${item.image} (exit=${res.status})`)
    }
  }

  console.log(
    `\n[keiko-bench] Pre-pull finished: pulled=${pulled}, skipped=${skippedCount}, build_only=${buildOnlyTasks.length}, failed=${failed.length}`,
  )
  if (failed.length > 0) {
    process.exit(1)
  }
}

try {
  main()
} catch (error) {
  console.error(`[keiko-bench] Error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
