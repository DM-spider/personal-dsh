import { parseCron, cronMatches, nextCronAt } from './cron.js'
/**
 * 文档归档插件 · 宿主半部（v0.3）
 *
 * 把收到的文件按项目收进「文档库」，一份文件同时写进每个输出目录（镜像）。
 * 只读来源：不移动、不删除、不改名原件。
 *
 * 目录分工：
 *  - 配置：<plugin root>/.archive/config.json（输入地址、输出地址、项目词表都在这里，热读）
 *  - 索引：<第一个输出地址>/.archive/index.json（主库；镜像只存文件）
 *  - 历史：<每个输出地址>/_历史版本/<项目>/（保留 60 天）
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'

export const inject = ['webServer']

const VERSION = '0.4.0'
const TZ = 'Asia/Shanghai'
const LOCK_TTL_MS = 15 * 60_000
const MAX_DEPTH = 12
const AMBIGUOUS_MS = 60_000
const MAX_ROOTS = 8

const PENDING_ID = '_pending'
const PENDING_NAME = '_待归属'
const HISTORY_NAME = '_历史版本'

const SKIP_NAME = [/^~\$/i, /\.tmp$/i, /\.crdownload$/i, /\.part$/i, /\.download$/i, /^\.DS_Store$/i, /^\.tmp-/i]

const DEFAULT_EXTENSIONS = [
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pdf', '.txt', '.md', '.csv',
  '.rtf', '.wps', '.et', '.dps', '.zip', '.rar', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.html',
]

/** 默认项目表：顺序即优先级，先命中先用。 */
const DEFAULT_PROJECTS = [
  { id: 'water', name: '水量溯源智能体', keywords: ['水量溯源', '光明水务', '数据中心升级', '三期', 'DMA'] },
  { id: 'loss', name: '漏损智能体', keywords: ['漏损'] },
  { id: 'jiahuan', name: '嘉环科技', keywords: ['嘉环'] },
  { id: 'hiring', name: '招聘', keywords: ['岗位JD', 'JD.', '算法工程师', '简历'] },
  { id: 'training', name: '培训与分享', keywords: ['沙龙', '分享会', '专题分享', '培训', '教学', '课程', '通知'] },
  { id: 'meeting', name: '部门会议', keywords: ['纪要', '逐字稿', '周会', '研讨', '交流会', '元宝纪要', '座谈'] },
  { id: 'weekly', name: '团队周报', keywords: ['周报'] },
  {
    id: 'material',
    name: '部门材料',
    keywords: ['软件产品部', '软件部', '大数据中心', '务虚会', '工单效率', '智能体应用需求', 'AI赋能', '生成结果', '共研团队', '云效AI', 'AI小组', 'AI产品研发', 'AI项目', 'AI团队', 'AI落地', '组织架构', '宣传册', '发展报告'],
  },
  { id: 'tools', name: '工具资料', keywords: ['漏洞', 'Proxifier', 'mcp', 'MCP', 'cli_eval', '模板', '实验 ', '知识库', '配置', '打开演示', '演示页', '完整包'] },
]

const DEFAULT_SOURCES = [
  {
    path: 'D:\\xwechat_files\\wxid_q22dygzkogms12_133f\\msg\\file',
    exclude: ['~$*', '*.tmp', '*.crdownload', '*实验 *'],
  },
]

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })

/** @param {Date} date */
function dayOf(date) {
  const value = dayFormat.format(date)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(date).toISOString().slice(0, 10)
}

function stamp(date) {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

/* --------------------------------- 路径 --------------------------------- */

/** @param {string} root */
function layout(root) {
  const meta = join(root, '.archive')
  return {
    root,
    meta,
    index: join(meta, 'index.json'),
    learned: join(meta, 'learned.json'),
    runs: join(meta, 'runs'),
    history: join(root, HISTORY_NAME),
    pending: join(root, PENDING_NAME),
  }
}

/** 配置文件只放在插件配置的根目录，和"输出地址"解耦。 */
function configPath(rt) {
  return join(rt.defaultRoot, '.archive', 'config.json')
}

async function loadJson(file, fallback) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value && typeof value === 'object' ? value : fallback
  } catch (_error) {
    return fallback
  }
}

async function saveJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

/* -------------------------------- 配置 -------------------------------- */

function defaultConfig(rt) {
  return {
    version: 1,
    roots: [resolve(rt.defaultRoot)],
    sources: DEFAULT_SOURCES,
    projects: DEFAULT_PROJECTS,
    extensions: DEFAULT_EXTENSIONS,
    schedule: { enabled: false, cron: DEFAULT_CRON },
    versioning: { historyDays: 60 },
    window: { days: 31 },
  }
}

function normalizeRoots(list, fallback) {
  const seen = new Set()
  const roots = []
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item || '').trim()
    if (!value || !isAbsolute(value)) continue
    const path = resolve(value)
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    roots.push(path)
    if (roots.length >= MAX_ROOTS) break
  }
  // 显式传空数组就是“一个都不要”，只有没配过时才落回默认目录。
  if (!Array.isArray(list)) roots.push(resolve(fallback))
  return roots
}

function normalizeSources(list) {
  const seen = new Set()
  const sources = []
  for (const item of Array.isArray(list) ? list : []) {
    const value = typeof item === 'string' ? { path: item } : item || {}
    const path = String(value.path || '').trim()
    if (!path || !isAbsolute(path)) continue
    const abs = resolve(path)
    if (seen.has(abs.toLowerCase())) continue
    seen.add(abs.toLowerCase())
    sources.push({
      id: 'src-' + createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 8),
      path: abs,
      exclude: Array.isArray(value.exclude) ? value.exclude.map(String).filter(Boolean) : ['~$*', '*.tmp', '*.crdownload'],
    })
    if (sources.length >= 20) break
  }
  return sources
}

async function loadConfig(rt) {
  const file = configPath(rt)
  const exists = existsSync(file)
  const raw = (await loadJson(file, null)) || defaultConfig(rt)
  const cfg = {
    roots: normalizeRoots(raw.roots, rt.defaultRoot),
    sources: normalizeSources(Array.isArray(raw.sources) ? raw.sources : DEFAULT_SOURCES),
    projects: Array.isArray(raw.projects) && raw.projects.length > 0
      ? raw.projects.map((item, i) => ({
          id: String(item && item.id ? item.id : 'project-' + (i + 1)),
          name: String((item && item.name) || '项目' + (i + 1)),
          keywords: Array.isArray(item && item.keywords) ? item.keywords.map(String).filter(Boolean) : [],
        }))
      : DEFAULT_PROJECTS,
    extensions: new Set((Array.isArray(raw.extensions) && raw.extensions.length > 0 ? raw.extensions : DEFAULT_EXTENSIONS)
      .map((item) => {
        const value = String(item).toLowerCase()
        return value.startsWith('.') ? value : '.' + value
      })),
    schedule: normalizeSchedule(raw.schedule),
    historyDays: Number((raw.versioning && raw.versioning.historyDays) || 60),
    windowDays: Math.max(1, Number((raw.window && raw.window.days) || 31)),
  }
  if (!exists) await saveJson(file, defaultConfig(rt))
  return cfg
}

/** 改配置：换主库时把索引和人工记忆一起迁过去。 */
async function updateConfig(rt, patch) {
  const cfg = await loadConfig(rt)
  const next = {
    ...defaultConfig(rt),
    ...(await loadJson(configPath(rt), {})),
  }
  const prevPrimary = cfg.roots[0]

  if (patch && Array.isArray(patch.roots)) {
    next.roots = normalizeRoots(patch.roots, rt.defaultRoot)
  } else {
    next.roots = cfg.roots
  }
  if (patch && Array.isArray(patch.sources)) {
    next.sources = normalizeSources(patch.sources)
  } else {
    next.sources = cfg.sources
  }
  next.projects = cfg.projects
  next.extensions = [...cfg.extensions]
  next.schedule = cfg.schedule
  next.versioning = { historyDays: cfg.historyDays }

  const nextPrimary = next.roots[0]
  if (prevPrimary && nextPrimary && resolve(prevPrimary) !== resolve(nextPrimary)) {
    await migrateLibrary(prevPrimary, nextPrimary)
  }
  await saveJson(configPath(rt), next)
  return next
}

async function migrateLibrary(from, to) {
  for (const name of ['index.json', 'learned.json']) {
    const src = join(from, '.archive', name)
    if (!existsSync(src)) continue
    const dest = join(to, '.archive', name)
    try {
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, await readFile(src), { flag: 'w' })
    } catch (_error) {
      /* 新主库不可写时保留旧索引，下次再试 */
    }
  }
}

/* -------------------------------- 工具 -------------------------------- */

/**
 * 落盘用名字：只削掉"同一份文件的下载痕迹"，保留原始大小写与可读性。
 * @param {string} name
 */
function displayName(name) {
  const ext = extname(name)
  let base = name.slice(0, name.length - ext.length)
  let prev = null
  while (prev !== base) {
    prev = base
    base = base.replace(/\s*[（(]\d+[)）]$/, '')
  }
  base = base.replace(/\s*[-_](副本|copy)$/i, '')
  base = base.replace(/\s*[（(]改[)）]$/, '')
  return base.trim() + ext
}

/** 文档键用的名字：落盘名再统一大小写。 */
function normalizeName(name) {
  return displayName(name).toLowerCase()
}

/** @param {string} name @param {number} mtimeMs */
function dateKeyOf(name, mtimeMs) {
  let match = /^(\d{4})(\d{2})(\d{2})/.exec(name)
  if (!match) match = /^(\d{4})[-._](\d{2})[-._](\d{2})/.exec(name)
  if (!match) {
    const short = /^(\d{2})(\d{2})(\d{2})[-_.]/.exec(name)
    if (short) match = ['', '20' + short[1], short[2], short[3]]
  }
  if (match) {
    const [m, d] = [Number(match[2]), Number(match[3])]
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${match[1]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }
  }
  return dayOf(new Date(mtimeMs))
}

/** 通配匹配（只用于 exclude，大小写不敏感）。 */
function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp('^' + escaped + '$', 'i')
}

function resolveProject(name, cfg, learned) {
  const remembered = learned[normalizeName(name)]
  if (remembered) {
    const project = cfg.projects.find((item) => item.id === remembered)
    if (project) return project
  }
  for (const project of cfg.projects) {
    for (const keyword of project.keywords) {
      if (keyword && name.toLowerCase().includes(keyword.toLowerCase())) return project
    }
  }
  return null
}

/* -------------------------------- 扫描 -------------------------------- */

async function listSourceFiles(source, cfg, errors) {
  const files = []
  const stack = [{ dir: source.path, depth: 0 }]
  const excludes = (source.exclude || []).map(globToRegExp)
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()
    if (depth > MAX_DEPTH) {
      errors.push({ code: 'too-deep', path: dir })
      continue
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      errors.push({ code: 'unreadable-dir', path: dir, message: String((error && error.code) || error) })
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (SKIP_NAME.some((re) => re.test(entry.name))) continue
      if (excludes.some((re) => re.test(entry.name))) continue
      if (!cfg.extensions.has(extname(entry.name).toLowerCase())) continue
      files.push(full)
    }
  }
  return files
}

/* -------------------------------- 复制 -------------------------------- */

async function hashOf(file) {
  const hash = createHash('sha256')
  await new Promise((resolvePromise, reject) => {
    const reader = createReadStream(file)
    reader.on('data', (chunk) => hash.update(chunk))
    reader.on('error', reject)
    reader.on('end', resolvePromise)
  })
  return hash.digest('hex')
}

/** 复制到目标卷的临时文件，校验后再改名；复制期间源文件变化判失败。 */
async function copyVerified(src, destDir, destName, before) {
  await mkdir(destDir, { recursive: true })
  const tmp = join(destDir, `.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  const hash = createHash('sha256')
  let bytes = 0
  try {
    await new Promise((resolvePromise, reject) => {
      const reader = createReadStream(src)
      const writer = createWriteStream(tmp)
      reader.on('data', (chunk) => {
        hash.update(chunk)
        bytes += chunk.length
      })
      reader.on('error', reject)
      writer.on('error', reject)
      writer.on('finish', resolvePromise)
      reader.pipe(writer)
    })
    if (before) {
      const after = await stat(src)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw Object.assign(new Error('source changed during copy'), { code: 'source-changed' })
      }
    }
    const dest = join(destDir, destName)
    await rename(tmp, dest)
    return { sha256: hash.digest('hex'), bytes, dest }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

async function uniqueName(dir, name, sha256) {
  const plain = join(dir, name)
  if (!existsSync(plain)) return name
  const ext = extname(name)
  const base = name.slice(0, name.length - ext.length)
  const versioned = `${base}-${sha256.slice(0, 8)}${ext}`
  if (!existsSync(join(dir, versioned))) return versioned
  for (let i = 2; i < 50; i += 1) {
    const candidate = `${base}-${sha256.slice(0, 8)}-${i}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
  return `${base}-${Date.now()}${ext}`
}

/* -------------------------------- 索引 -------------------------------- */

async function loadIndex(p) {
  const value = await loadJson(p.index, null)
  if (value && value.version === 2 && value.docs && typeof value.docs === 'object') {
    if (!value.seen || typeof value.seen !== 'object') value.seen = {}
    return value
  }
  return { version: 2, docs: {}, seen: {} }
}

async function loadLearned(p) {
  const value = await loadJson(p.learned, null)
  return value && typeof value === 'object' ? value : {}
}

/* -------------------------------- 运行锁 -------------------------------- */

async function acquireLock(p, runId) {
  await mkdir(p.meta, { recursive: true })
  try {
    const prev = JSON.parse(await readFile(join(p.meta, 'run.lock'), 'utf8'))
    const age = Date.now() - Date.parse(prev.at || 0)
    if (Number.isFinite(age) && age >= 0 && age < LOCK_TTL_MS) return { ok: false, holder: prev }
  } catch (_error) {
    /* 没有锁或锁损坏，直接接管 */
  }
  await writeFile(join(p.meta, 'run.lock'), JSON.stringify({ runId, at: new Date().toISOString(), pid: process.pid }), 'utf8')
  return { ok: true }
}

async function releaseLock(p, runId) {
  try {
    const current = JSON.parse(await readFile(join(p.meta, 'run.lock'), 'utf8'))
    if (current.runId === runId) await rm(join(p.meta, 'run.lock'), { force: true })
  } catch (_error) {
    /* 锁已不在 */
  }
}

/* -------------------------------- 归档 -------------------------------- */

function compareFreshness(existing, incoming) {
  if (existing.dateKey !== incoming.dateKey) return incoming.dateKey > existing.dateKey ? 'newer' : 'older'
  const diff = incoming.mtimeMs - existing.mtimeMs
  if (Math.abs(diff) < AMBIGUOUS_MS) return 'ambiguous'
  return diff > 0 ? 'newer' : 'older'
}

/** 把某一份文档写进所有输出目录；已存在且大小一致的跳过。 */
async function copyToRoots(cfg, relPath, srcFile, before) {
  let bytes = 0
  const projectName = relPath.split(/[\\/]/)[0]
  const fileName = basename(relPath)
  for (const root of cfg.roots) {
    const dest = join(root, relPath)
    if (existsSync(dest)) continue
    const copied = await copyVerified(srcFile, join(root, projectName), fileName, before)
    bytes += copied.bytes
  }
  return bytes
}

/** 新加输出目录后，把已有文档补齐到缺失的位置。 */
async function healMirrors(cfg, index, stats, errors) {
  const roots = cfg.roots
  for (const doc of Object.values(index.docs || {})) {
    if (!doc || !doc.relPath) continue
    const present = roots.map((root) => existsSync(join(root, doc.relPath)))
    const from = present.indexOf(true)
    if (from < 0) continue
    for (let i = 0; i < roots.length; i += 1) {
      if (present[i]) continue
      try {
        const source = join(roots[from], doc.relPath)
        const before = await stat(source)
        await copyVerified(source, dirname(join(roots[i], doc.relPath)), basename(doc.relPath), before)
        stats.mirrored += 1
      } catch (error) {
        errors.push({ code: 'mirror-failed', path: join(roots[i], doc.relPath), message: String((error && error.message) || error) })
      }
    }
  }
}

async function runOnce(rt, trigger) {
  const startedAt = new Date()
  const runId = `archive-${stamp(startedAt)}-${Math.random().toString(16).slice(2, 6)}`
  const cfg = await loadConfig(rt)
  if (cfg.roots.length === 0) return { ok: false, error: 'no-root', message: '还没有输出地址，先加一个再归档。', runId }
  if (cfg.sources.length === 0) return { ok: false, error: 'no-source', message: '还没有输入地址，先加一个再归档。', runId }
  const p = layout(cfg.roots[0])
  if (!existsSync(p.root)) {
    return { ok: false, error: 'primary-missing', root: p.root, runId }
  }
  const lock = await acquireLock(p, runId)
  if (!lock.ok) return { ok: false, error: 'busy', holder: lock.holder, runId }

  const index = await loadIndex(p)
  const learned = await loadLearned(p)
  const errors = []
  const changes = []
  const cutoff = dayOf(new Date(Date.now() - cfg.windowDays * 86400_000))
  const stats = { scanned: 0, added: 0, updated: 0, duplicates: 0, older: 0, skipped: 0, pending: 0, mirrored: 0, failed: 0, tooOld: 0, bytes: 0 }

  try {
    for (const source of cfg.sources) {
      if (!existsSync(source.path)) {
        errors.push({ code: 'source-missing', sourceId: source.id, path: source.path })
        continue
      }
      const files = await listSourceFiles(source, cfg, errors)
      for (const file of files) {
        stats.scanned += 1
        try {
          const before = await stat(file)
          const name = basename(file)
          const dateKey = dateKeyOf(name, before.mtimeMs)
          // 只收窗口期内的文件，更早的不再收进来。
          if (dateKey < cutoff) {
            stats.tooOld += 1
            continue
          }
          const seen = index.seen[file]
          if (seen && seen.size === before.size && seen.mtimeMs === before.mtimeMs && index.docs[seen.key]) {
            const known = index.docs[seen.key]
            const copy = known.relPath ? join(cfg.roots[0], known.relPath) : ''
            if (copy && existsSync(copy)) {
              known.lastSeenAt = new Date().toISOString()
              stats.skipped += 1
              continue
            }
            // 索引里有记录、盘上却没有：忘掉这条，让它走下面的复制流程补回来。
            delete index.seen[file]
          }

          const project = resolveProject(name, cfg, learned) || { id: PENDING_ID, name: PENDING_NAME }
          const key = project.id + '|' + normalizeName(name)
          const sha256 = await hashOf(file)
          const existing = index.docs[key]
          const now = new Date().toISOString()

          if (existing && existing.sha256 === sha256) {
            existing.aliases = upsertAlias(existing.aliases, source.id, file, name, now)
            existing.lastSeenAt = now
            index.seen[file] = { key, size: before.size, mtimeMs: before.mtimeMs, sha256 }
            const copy = existing.relPath ? join(cfg.roots[0], existing.relPath) : ''
            if (copy && !existsSync(copy)) {
              // 副本被外部删掉了，按同一份内容补一份回去。
              await copyToRoots(cfg, existing.relPath, file, before)
              stats.mirrored += 1
              changes.push({ action: 'restored', name, project: project.name })
            }
            stats.duplicates += 1
            continue
          }

          if (existing) {
            const verdict = compareFreshness(existing, { dateKey, mtimeMs: before.mtimeMs })
            if (verdict !== 'newer') {
              existing.aliases = upsertAlias(existing.aliases, source.id, file, name, now)
              index.seen[file] = { key, size: before.size, mtimeMs: before.mtimeMs, sha256 }
              if (verdict === 'ambiguous') {
                errors.push({ code: 'ambiguous-version', path: file, key, message: '两份时间相同、内容不同，保留已有那份' })
                changes.push({ action: 'ambiguous', name, project: project.name })
              } else {
                stats.older += 1
              }
              continue
            }

            // 新版本：每个输出目录里的旧文件都挪进历史，再写新内容
            for (const root of cfg.roots) {
              const old = join(root, existing.relPath)
              if (!existsSync(old)) continue
              const historyDir = join(root, HISTORY_NAME, project.name)
              await mkdir(historyDir, { recursive: true })
              await rename(old, join(historyDir, `${stamp(startedAt)}-${existing.fileName}`))
            }
            const bytes = await copyToRoots(cfg, existing.relPath, file, before)
            existing.history = Array.isArray(existing.history) ? existing.history : []
            existing.history.push({
              sha256: existing.sha256,
              size: existing.size,
              fileName: existing.fileName,
              replacedAt: now,
            })
            existing.sha256 = sha256
            existing.size = before.size
            existing.mtimeMs = before.mtimeMs
            existing.dateKey = dateKey
            existing.updatedAt = now
            existing.lastSeenAt = now
            existing.runId = runId
            existing.aliases = upsertAlias(existing.aliases, source.id, file, name, now)
            index.seen[file] = { key, size: before.size, mtimeMs: before.mtimeMs, sha256 }
            stats.updated += 1
            stats.bytes += bytes
            changes.push({ action: 'updated', name, project: project.name })
            continue
          }

          // 新文档
          const targetName = await uniqueName(join(cfg.roots[0], project.name), displayName(name), sha256)
          const relPath = join(project.name, targetName)
          const bytes = await copyToRoots(cfg, relPath, file, before)
          index.docs[key] = {
            key,
            projectId: project.id,
            projectName: project.name,
            fileName: targetName,
            relPath,
            size: before.size,
            sha256,
            dateKey,
            mtimeMs: before.mtimeMs,
            addedAt: now,
            updatedAt: now,
            lastSeenAt: now,
            runId,
            aliases: [{ sourceId: source.id, sourcePath: file, name, seenAt: now }],
            history: [],
          }
          index.seen[file] = { key, size: before.size, mtimeMs: before.mtimeMs, sha256 }
          stats.added += 1
          stats.bytes += bytes
          stats.pending += project.id === PENDING_ID ? 1 : 0
          changes.push({ action: 'added', name, project: project.name })
        } catch (error) {
          stats.failed += 1
          errors.push({ code: (error && error.code) || 'copy-failed', path: file, message: String((error && error.message) || error) })
        }
      }
    }

    await healMirrors(cfg, index, stats, errors)
    await healNames(cfg, index)
    for (const root of cfg.roots) await purgeHistory(root, cfg.historyDays, errors)
    await saveJson(p.index, index)
    await saveJson(p.learned, learned)
  } finally {
    await releaseLock(p, runId)
  }

  const finishedAt = new Date()
  const status = stats.failed === 0 ? 'succeeded' : stats.added + stats.updated > 0 ? 'partial' : 'failed'
  const record = {
    runId,
    plugin: 'archive',
    version: VERSION,
    trigger,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status,
    stats,
    roots: cfg.roots,
    changes: changes.slice(0, 40),
    errors: errors.slice(0, 30),
    errorCount: errors.length,
  }
  await mkdir(join(p.runs, dayOf(finishedAt)), { recursive: true })
  await writeFile(join(p.runs, dayOf(finishedAt), `${runId}.json`), JSON.stringify(record, null, 2), 'utf8')
  await appendFile(join(p.runs, `${dayOf(finishedAt)}.jsonl`), JSON.stringify(record) + '\n', 'utf8')
  return { ok: true, run: record }
}

function upsertAlias(aliases, sourceId, sourcePath, name, at) {
  const list = Array.isArray(aliases) ? aliases : []
  const found = list.find((item) => item && item.sourcePath === sourcePath)
  if (found) {
    found.seenAt = at
    found.name = name
    return list
  }
  list.push({ sourceId, sourcePath, name, seenAt: at })
  return list
}

/** 把历史遗留的 `X(1).ext` 这类名字改成干净名字（同一份文件只差下载痕迹）。 */
async function healNames(cfg, index) {
  for (const doc of Object.values(index.docs || {})) {
    if (!doc || !doc.fileName) continue
    const desired = displayName(doc.fileName)
    if (desired === doc.fileName) continue
    const projectName = doc.projectName || PENDING_NAME
    let renamed = false
    for (const root of cfg.roots) {
      const from = join(root, doc.relPath)
      const to = join(root, projectName, desired)
      if (from === to || !existsSync(from) || existsSync(to)) continue
      try {
        await rename(from, to)
        renamed = true
      } catch (_error) {
        /* 改名失败不影响归档结果 */
      }
    }
    if (renamed) {
      doc.fileName = desired
      doc.relPath = join(projectName, desired)
    }
  }
}

async function purgeHistory(root, days, errors) {
  const history = join(root, HISTORY_NAME)
  if (!existsSync(history)) return
  const cutoff = Date.now() - Math.max(1, days) * 86400_000
  const stack = [history]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (_error) {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      try {
        const info = await stat(full)
        if (info.mtimeMs < cutoff) await rm(full, { force: true })
      } catch (error) {
        errors.push({ code: 'history-purge-failed', path: full, message: String((error && error.message) || error) })
      }
    }
  }
}

/* -------------------------------- 查询 -------------------------------- */

/** 最近一次运行：按日期目录倒着找，今天没跑就取更早的一次。 */
async function lastRunOf(p) {
  try {
    const days = (await readdir(p.runs)).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort()
    for (let index = days.length - 1; index >= 0; index -= 1) {
      const dir = join(p.runs, days[index])
      const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.json')).sort()
      if (names.length > 0) return JSON.parse(await readFile(join(dir, names[names.length - 1]), 'utf8'))
    }
  } catch (_error) {
    /* 还没跑过 */
  }
  return null
}

const DEFAULT_CRON = '30 18 * * *'

/** 老的「18:30」这种时间点配置迁到 cron。 */
function legacyCron(time) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim())
  if (!match) return null
  return Number(match[2]) + ' ' + Number(match[1]) + ' * * *'
}

function normalizeSchedule(raw) {
  const text = String((raw && raw.cron) || '').trim() || legacyCron(raw && raw.time) || DEFAULT_CRON
  const cron = parseCron(text)
  return { enabled: Boolean(raw && raw.enabled), cron: cron ? cron.text : DEFAULT_CRON }
}

function nextRunAt(schedule) {
  if (!schedule || !schedule.enabled) return null
  const at = nextCronAt(schedule.cron)
  return at === null ? null : new Date(at).toISOString()
}

async function readStatus(rt) {
  const cfg = await loadConfig(rt)
  const primary = cfg.roots[0] || null
  const p = primary ? layout(primary) : null
  const index = p ? await loadIndex(p) : { docs: {} }
  const docs = Object.values(index.docs || {})
  const pending = docs.filter((item) => item.projectId === PENDING_ID)
  const byProject = new Map()
  for (const doc of docs) {
    if (doc.projectId === PENDING_ID) continue
    const entry = byProject.get(doc.projectId) || { id: doc.projectId, name: doc.projectName, files: 0, bytes: 0, lastAt: null }
    entry.files += 1
    entry.bytes += doc.size || 0
    if (doc.updatedAt && (!entry.lastAt || doc.updatedAt > entry.lastAt)) entry.lastAt = doc.updatedAt
    byProject.set(doc.projectId, entry)
  }
  const sourceCount = new Map()
  for (const doc of docs) {
    const alias = (doc.aliases || []).find((item) => item && item.sourcePath)
    if (!alias) continue
    const seen = String(alias.sourcePath).toLowerCase()
    for (const source of cfg.sources) {
      if (seen.startsWith(source.path.toLowerCase())) {
        sourceCount.set(source.path, (sourceCount.get(source.path) || 0) + 1)
        break
      }
    }
  }
  let busy = false
  if (p) {
    try {
      const holder = JSON.parse(await readFile(join(p.meta, 'run.lock'), 'utf8'))
      busy = Date.now() - Date.parse(holder.at || 0) < LOCK_TTL_MS
    } catch (_error) {
      busy = false
    }
  }
  return {
    ok: true,
    version: VERSION,
    primary,
    busy,
    fileCount: docs.length - pending.length,
    pendingCount: pending.length,
    bytes: docs.reduce((sum, item) => sum + (item.size || 0), 0),
    projects: [...byProject.values()].sort((a, b) => b.files - a.files),
    pending: pending
      .slice(0, 50)
      .map((item) => ({ key: item.key, name: item.fileName, size: item.size, dateKey: item.dateKey })),
    schedule: { ...cfg.schedule, nextRunAt: nextRunAt(cfg.schedule) },
    roots: cfg.roots.map((path, i) => ({
      path,
      primary: i === 0,
      readable: existsSync(path),
      files: docs.filter((doc) => existsSync(join(path, doc.relPath))).length,
    })),
    sources: cfg.sources.map((source) => ({
      id: source.id,
      path: source.path,
      readable: existsSync(source.path),
      files: sourceCount.get(source.path) || 0,
      exclude: source.exclude,
    })),
    projectsConfigured: cfg.projects.map((item) => ({ id: item.id, name: item.name })),
    windowDays: cfg.windowDays,
    lastRun: p ? await lastRunOf(p) : null,
  }
}

async function preview(rt) {
  const cfg = await loadConfig(rt)
  const p = cfg.roots[0] ? layout(cfg.roots[0]) : null
  const learned = p ? await loadLearned(p) : {}
  const index = p ? await loadIndex(p) : { docs: {} }
  const errors = []
  const rows = []
  const cutoff = dayOf(new Date(Date.now() - cfg.windowDays * 86400_000))
  let tooOld = 0
  for (const source of cfg.sources) {
    if (!existsSync(source.path)) {
      errors.push({ code: 'source-missing', sourceId: source.id, path: source.path })
      continue
    }
    const files = await listSourceFiles(source, cfg, errors)
    for (const file of files) {
      const name = basename(file)
      const info = await stat(file)
      const dateKey = dateKeyOf(name, info.mtimeMs)
      if (dateKey < cutoff) {
        tooOld += 1
        continue
      }
      const project = resolveProject(name, cfg, learned)
      const key = (project ? project.id : PENDING_ID) + '|' + normalizeName(name)
      rows.push({
        name,
        size: info.size,
        dateKey,
        project: project ? project.name : PENDING_NAME,
        key,
        known: Boolean(index.docs[key]),
        sourceId: source.id,
      })
    }
  }
  rows.sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)))
  return {
    ok: true,
    dryRun: true,
    count: rows.length,
    tooOld,
    totalBytes: rows.reduce((sum, item) => sum + item.size, 0),
    byProject: rows.reduce((acc, item) => {
      acc[item.project] = (acc[item.project] || 0) + 1
      return acc
    }, {}),
    rows,
    errors,
  }
}

/* -------------------------------- 归位 -------------------------------- */

async function assign(rt, request) {
  const cfg = await loadConfig(rt)
  if (cfg.roots.length === 0) return { ok: false, error: 'no-root', message: '还没有输出地址。' }
  const p = layout(cfg.roots[0])
  const index = await loadIndex(p)
  const learned = await loadLearned(p)
  const key = String(request.key || '')
  const targetId = String(request.projectId || '')
  const project = cfg.projects.find((item) => item.id === targetId)
  if (!project) return { ok: false, error: 'unknown-project' }
  const doc = index.docs[key]
  if (!doc) return { ok: false, error: 'record-not-found' }
  if (doc.projectId === project.id) return { ok: true, moved: false, project: project.name }

  const nextKey = project.id + '|' + normalizeName(doc.fileName)
  let moved = false
  for (const root of cfg.roots) {
    const from = join(root, doc.relPath)
    if (!existsSync(from)) continue
    const dir = join(root, project.name)
    await mkdir(dir, { recursive: true })
    const destName = await uniqueName(dir, doc.fileName, doc.sha256)
    await rename(from, join(dir, destName))
    doc.fileName = destName
    moved = true
  }
  doc.relPath = join(project.name, doc.fileName)

  delete index.docs[key]
  doc.key = nextKey
  doc.projectId = project.id
  doc.projectName = project.name
  doc.updatedAt = new Date().toISOString()
  index.docs[nextKey] = doc
  for (const alias of doc.aliases || []) {
    if (index.seen[alias.sourcePath]) index.seen[alias.sourcePath].key = nextKey
  }
  learned[normalizeName(doc.fileName)] = project.id
  await saveJson(p.index, index)
  await saveJson(p.learned, learned)
  return { ok: true, moved, project: project.name, key: nextKey }
}

/* -------------------------------- 项目 -------------------------------- */

/** 新建项目：写进配置，并在每个输出地址下建好空目录。 */
async function createProject(rt, name) {
  const cfg = await loadConfig(rt)
  const clean = String(name || '').replace(/[\\/:*?"<>|]/g, '').trim()
  if (!clean) return { ok: false, error: 'bad-name' }
  if (clean === PENDING_NAME || clean === HISTORY_NAME) return { ok: false, error: 'reserved-name' }
  if (cfg.projects.some((item) => item.name.toLowerCase() === clean.toLowerCase())) return { ok: false, error: 'exists' }

  const id = 'p-' + createHash('sha1').update(clean.toLowerCase()).digest('hex').slice(0, 8)
  const raw = (await loadJson(configPath(rt), {})) || {}
  raw.projects = [...cfg.projects, { id, name: clean, keywords: [] }]
  await saveJson(configPath(rt), raw)
  for (const root of cfg.roots) {
    try {
      await mkdir(join(root, clean), { recursive: true })
    } catch (_error) {
      /* 只读的镜像目录不影响创建 */
    }
  }
  return { ok: true, project: { id, name: clean } }
}

/* -------------------------------- 定时 -------------------------------- */

const SCHEDULE_FILE = 'schedule.json'

async function startScheduler(rt) {
  const timer = setInterval(async () => {
    try {
      const cfg = await loadConfig(rt)
      if (!cfg.schedule.enabled) return
      if (cfg.roots.length === 0) return
      const cron = parseCron(cfg.schedule.cron)
      if (!cron) return
      const now = new Date()
      if (!cronMatches(cron, now)) return
      const meta = layout(cfg.roots[0]).meta
      const state = await loadJson(join(meta, SCHEDULE_FILE), {})
      const minuteKey = dayOf(now) + 'T' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
      if (state.lastScheduledMinute === minuteKey) return
      await saveJson(join(meta, SCHEDULE_FILE), { ...state, lastScheduledMinute: minuteKey, lastScheduledAt: now.toISOString() })
      await runOnce(rt, 'scheduled')
    } catch (_error) {
      /* 定时失败不抛出，下一轮再试 */
    }
  }, 30_000)
  if (typeof timer.unref === 'function') timer.unref()
  return () => clearInterval(timer)
}

/* -------------------------------- HTTP -------------------------------- */

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) return ''
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'cache-control': 'no-store',
}

function send(res, status, body) {
  res.writeHead(status, { ...CORS, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const defaultRoot = resolve(String((rawConfig && rawConfig.root) || 'D:\\WorkingSet\\深水工作\\文档库'))
  if (!isAbsolute(defaultRoot)) throw new Error('archive root must be absolute: ' + defaultRoot)
  const rt = { defaultRoot }

  ctx.effect(() => startScheduler(rt), 'archive.scheduler')

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/status',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        try {
          send(res, 200, await readStatus(rt))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.status-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/run',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        let trigger = 'manual'
        if (body) {
          try {
            const parsed = JSON.parse(body)
            if (parsed && ['manual', 'scheduled', 'retry', 'smoke'].includes(parsed.trigger)) trigger = parsed.trigger
          } catch (_error) {
            return send(res, 400, { ok: false, error: 'bad-json' })
          }
        }
        try {
          send(res, 200, await runOnce(rt, trigger))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.run-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/preview',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          send(res, 200, await preview(rt))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.preview-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/assign',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        if (!body) return send(res, 400, { ok: false, error: 'empty' })
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch (_error) {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
        try {
          send(res, 200, await assign(rt, parsed || {}))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.assign-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/schedule',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        let parsed
        try {
          parsed = body ? JSON.parse(body) : {}
        } catch (_error) {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
        try {
          const cfg = await loadConfig(rt)
          const cronText = parsed.cron === undefined ? cfg.schedule.cron : String(parsed.cron || '').trim()
          if (!parseCron(cronText)) {
            return send(res, 400, { ok: false, error: 'bad-cron', message: 'cron 表达式不合法，格式是「分 时 日 月 周」，例如 30 18 * * *。' })
          }
          const next = {
            enabled: parsed.enabled === undefined ? cfg.schedule.enabled : Boolean(parsed.enabled),
            cron: parseCron(cronText).text,
          }
          const raw = (await loadJson(configPath(rt), {})) || {}
          raw.schedule = next
          await saveJson(configPath(rt), raw)
          send(res, 200, { ok: true, schedule: { ...next, nextRunAt: nextRunAt(next) } })
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.schedule-route',
  )

  // 改输入 / 输出地址：整表替换，前端只管把数组发上来。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/config',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        let parsed
        try {
          parsed = body ? JSON.parse(body) : {}
        } catch (_error) {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
        try {
          await updateConfig(rt, parsed || {})
          send(res, 200, await readStatus(rt))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.config-route',
  )

  // 新建项目：只建目录，不猜关键词。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/archive/project',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        const body = await readBody(req)
        let parsed
        try {
          parsed = body ? JSON.parse(body) : {}
        } catch (_error) {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
        try {
          send(res, 200, await createProject(rt, parsed && parsed.name))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'archive.project-route',
  )
}
