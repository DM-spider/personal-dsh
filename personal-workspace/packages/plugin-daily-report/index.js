/**
 * 报告插件 · 宿主半部
 *
 * 一份扫描，三种周期：
 *   日报 —— 逐轮明细，支持独立 cron 定时生成；
 *   周报 / 月报 —— 汇总日报，支持独立 cron 定时生成；
 *   项目周报 —— 从工作日报中取单个项目，单独成稿并单独定时。
 *
 * 来源：dsh 会话（宿主日志）与各 Agent 的会话目录、数据库文件，来源可在面板里增删。
 * 输出：一个或多个目录，第一份为主库，其余各写一份同样的报告。
 *
 * 三条硬规矩（沿用 V1 方案）：
 *  - 只统计 Asia/Shanghai 时间窗内的事件，完成以 turn/end 的 completed 为准；
 *  - 自动续跑、运行时上下文这类注入消息不算用户请求，不能进正文；
 *  - 手改过的稿子不覆盖，另存新版本。
 */
import { createHash, randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectAlmaRange, resolveAlmaDatabase } from './alma-source.js'
import { collectAntigravityRange, resolveAntigravityDatabase } from './antigravity-source.js'
import { collectOpenCodeRange, resolveOpenCodeDatabase } from './opencode-source.js'
import { collectClaudeRange } from './claude-source.js'
import { collectCodexRange } from './codex-source.js'
import { containsPath, localProjectResolver, matchProject, migrateProjects, normalizeProjectRoots, normalizeProjects } from './project-scope.js'
import { DEFAULT_CRONS, cronMatches, parseCron, nextCronAt, normalizeSchedules, runDueTasks, scheduledKey } from './report-schedule.js'
import { archiveRootOf, collectArchiveRange, collectWorkBuddyRange, mergeSessionEntries } from './sync-source.js'
import { refreshArchive } from './sync-git.js'
import { registerInteractionReview } from './interaction-review.js'
import { inspectAnnotationReferences, loadAnnotationReferences } from './ref-docs.js'

export const inject = ['sessionQuery', 'webServer']

const VERSION = '0.11.2'
// 生成报告不需要长时间推理；默认档位会把预算耗在思考上，导致正文被截断。
const REPORT_REASONING_EFFORT = 'low'

// 批注：单期条数、单条长度。够用即可，超了让人先整理。
const ANNOTATION_LIMIT = 200
const ANNOTATION_NOTE_LIMIT = 2000
const ANNOTATION_QUOTE_LIMIT = 600
const ANNOTATION_BLOCK_LIMIT = 800
const TZ = 'Asia/Shanghai'
const DAY = 86_400_000
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000
const MAX_TURNS_PER_SESSION = 400
const MAX_SESSIONS = 200
const MAX_ROOTS = 8
const MAX_SOURCES = 12
const MAX_PROJECTS = 20
const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))

const PERIODS = ['daily', 'weekly', 'monthly']
const SOURCE_LABEL = { dsh: 'dsh', codex: 'Codex', claude: 'Claude Code', alma: 'Alma', opencode: 'OpenCode', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', sync: '同步会话仓库', unknown: '未识别' }

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
const clockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/* -------------------------------- 时间 -------------------------------- */

function dayOf(ms) {
  const value = dayFormat.format(new Date(ms))
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(ms).toISOString().slice(0, 10)
}

function clockOf(ms) {
  return clockFormat.format(new Date(ms))
}

function dayStart(key) {
  return new Date(`${key}T00:00:00+08:00`).getTime()
}

function shanghaiDate(ms) {
  return new Date(ms + SHANGHAI_OFFSET)
}

function weekdayOf(ms) {
  return WEEKDAYS[shanghaiDate(ms).getUTCDay()]
}

function isoWeekOf(ms) {
  const at = shanghaiDate(ms)
  const thursday = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
  thursday.setUTCDate(thursday.getUTCDate() - ((thursday.getUTCDay() + 6) % 7) + 3)
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4))
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3)
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * DAY))
  return { year: thursday.getUTCFullYear(), week }
}

function weekStart(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const monday = new Date(Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7)))
  monday.setUTCDate(monday.getUTCDate() + (week - 1) * 7)
  monday.setUTCHours(0, 0, 0, 0)
  return monday.getTime() - SHANGHAI_OFFSET
}

function monthStart(year, month) {
  return Date.UTC(year, month - 1, 1) - SHANGHAI_OFFSET
}

function spanLabel(start, end) {
  const from = shanghaiDate(start)
  const to = shanghaiDate(end - DAY)
  const sameYear = from.getUTCFullYear() === to.getUTCFullYear()
  const head = (sameYear ? '' : from.getUTCFullYear() + '年') + (from.getUTCMonth() + 1) + '月' + from.getUTCDate() + '日'
  const tail = (sameYear ? '' : to.getUTCFullYear() + '年') + (to.getUTCMonth() + 1) + '月' + to.getUTCDate() + '日'
  return head + ' – ' + tail
}

function periodKey(period, ms) {
  if (period === 'daily') return dayOf(ms)
  if (period === 'monthly') {
    const at = shanghaiDate(ms)
    return at.getUTCFullYear() + '-' + String(at.getUTCMonth() + 1).padStart(2, '0')
  }
  const { year, week } = isoWeekOf(ms)
  return year + '-W' + String(week).padStart(2, '0')
}

function periodRange(period, key, scope = 'work') {
  if (period === 'daily') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error('bad-key')
    const start = dayStart(key)
    if (!Number.isFinite(start) || dayOf(start) !== key) throw new Error('bad-key')
    return { start, end: start + DAY, label: key + ' ' + weekdayOf(start) }
  }
  if (period === 'weekly') {
    const match = /^(\d{4})-W(\d{2})$/.exec(key)
    if (!match) throw new Error('bad-key')
    const start = weekStart(Number(match[1]), Number(match[2]))
    if (periodKey(period, start) !== key) throw new Error('bad-key')
    if (scope === 'study') {
      // 学习周报按完整自然周（周一至周日）统计与展示。
      const end = start + 7 * DAY
      return { start, end, scanStart: start, scanEnd: end, label: spanLabel(start, end) }
    }
    // 工作周报与项目周报：标题与提交周期写周一至周五，统计扫描前移纳入上周六、上周日。
    const end = start + 5 * DAY
    return { start, end, scanStart: start - 2 * DAY, scanEnd: end, label: spanLabel(start, end) }
  }
  const match = /^(\d{4})-(\d{2})$/.exec(key)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) throw new Error('bad-key')
  const start = monthStart(Number(match[1]), Number(match[2]))
  const end = monthStart(Number(match[1]), Number(match[2]) + 1)
  return { start, end, label: match[1] + '年' + Number(match[2]) + '月' }
}

/** 面板上给人看的标签：都带年份，星期单独拆出来。 */
function shortLabelOf(period, key, range) {
  const start = shanghaiDate(range.start)
  if (period === 'daily') {
    return {
      text: start.getUTCFullYear() + '年' + (start.getUTCMonth() + 1) + '月' + start.getUTCDate() + '日',
      weekday: weekdayOf(range.start),
    }
  }
  if (period === 'weekly') {
    const end = shanghaiDate(range.end - DAY)
    const head = start.getUTCFullYear() + '年' + (start.getUTCMonth() + 1) + '月' + start.getUTCDate() + '日'
    const tail = (end.getUTCFullYear() === start.getUTCFullYear() ? '' : end.getUTCFullYear() + '年') + (end.getUTCMonth() + 1) + '月' + end.getUTCDate() + '日'
    return { text: head + ' – ' + tail, weekday: null }
  }
  const [year, month] = key.split('-')
  return { text: year + '年' + Number(month) + '月', weekday: null }
}

function shiftKey(period, key, delta) {
  if (period === 'daily') return dayOf(dayStart(key) + delta * DAY)
  if (period === 'monthly') {
    const [year, month] = key.split('-').map(Number)
    return periodKey('monthly', monthStart(year, month + delta))
  }
  const [year, week] = key.replace('-W', '-').split('-').map(Number)
  return periodKey('weekly', weekStart(year, week) + delta * 7 * DAY)
}

function currentKey(period, now) {
  return periodKey(period, now || Date.now())
}

/* -------------------------------- 文本 -------------------------------- */

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max) + '…' : value
}

/** 超长输出保留开头与结尾，避免只截开头而丢掉最终结论。 */
function clipHeadTail(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  if (max < 40) return value.slice(0, max) + '…'
  const head = Math.floor(max * 0.4)
  const tail = max - head - 3
  return value.slice(0, head).trimEnd() + ' … ' + value.slice(value.length - tail).trimStart()
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function parseJson(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string' || !value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (_error) {
    return {}
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/* 注入内容一律不算用户请求：自动续跑、运行时上下文快照、时间采样、技能提醒。 */
const NOISE_HEAD = [
  /^current runtime context\b/i,
  /^time sampled while preparing\b/i,
  /^browser time zone for this request\b/i,
  /^<system-reminder>/i,
  /^<goal_(round|blocked|paused|complete)>/i,
  /^<environment_context>/i,
  /^<user_instructions>/i,
  /^<turn_aborted>/i,
  /^<task-notification>/i,
  /^the approval policy changed\b/i,
  /^the permission mode changed\b/i,
  /^the following is the codex agent history/i,
]

const NOISE_CUT = [
  /\n?current runtime context\./i,
  /\n?this snapshot supersedes earlier/i,
  /\ntime sampled while preparing turn/i,
  /\n?<system-reminder>/i,
  /\n?<goal_round>/i,
  /\n?<environment_context>/i,
]

function cleanRequest(text) {
  let value = String(text || '')
  for (const tag of ['environment_context', 'user_instructions', 'external_codex_apps_open_page', 'codex_internal_context', 'system_reminder']) {
    value = value.replace(new RegExp('<' + tag + '[^>]*>[\\s\\S]*?</' + tag + '>', 'gi'), '')
  }
  value = value.replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
  value = value.replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
  value = value.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '').replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
  const trimmed = value.trim()
  if (!trimmed) return ''
  for (const pattern of NOISE_HEAD) if (pattern.test(trimmed)) return ''
  let cut = trimmed
  for (const pattern of NOISE_CUT) {
    const match = pattern.exec(cut)
    if (match && match.index > 0) cut = cut.slice(0, match.index)
  }
  return cut.replace(/\s+/g, ' ').trim()
}

/* -------------------------------- 配置 -------------------------------- */

function configFile() {
  return join(PLUGIN_ROOT, '.report', 'config.json')
}

function stateFile() {
  return join(PLUGIN_ROOT, '.report', 'state.json')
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

function defaultSources() {
  const codex = join(homedir(), '.codex', 'sessions')
  const claude = join(homedir(), '.claude', 'projects')
  const workbuddy = join(homedir(), '.workbuddy', 'projects')
  return [
    { id: 'dsh', kind: 'dsh', label: 'dsh 会话', path: '', enabled: true, builtin: true },
    { id: 'codex', kind: 'codex', label: 'Codex', path: codex, enabled: existsSync(codex) },
    { id: 'claude', kind: 'claude', label: 'Claude Code', path: claude, enabled: existsSync(claude) },
    { id: 'workbuddy', kind: 'workbuddy', label: 'WorkBuddy', path: workbuddy, enabled: existsSync(workbuddy) },
  ]
}

async function detectKind(path) {
  const info = await stat(path).catch(() => null)
  if (!info) return 'unknown'
  // 数据库类来源的会话都存 SQLite：可以选库文件，也可以选数据目录。
  if (info.isFile()) {
    if (/chat_threads\.db$/i.test(path)) return 'alma'
    if (/opencode\.db$/i.test(path)) return 'opencode'
    if (/conversation_summaries\.db$/i.test(path)) return 'antigravity'
    return 'unknown'
  }
  if (existsSync(join(path, 'chat_threads.db'))) return 'alma'
  if (existsSync(join(path, 'opencode.db'))) return 'opencode'
  if (existsSync(join(path, 'conversation_summaries.db'))) return 'antigravity'
  if (await archiveRootOf(path)) return 'sync'
  if (/[\\/]\.workbuddy(?:-ai)?[\\/]/i.test(path)) return 'workbuddy'
  let entries = []
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (_error) {
    return 'unknown'
  }
  if (entries.some((entry) => /^\d{4}$/.test(entry.name))) return 'codex'
  for (const entry of entries.filter((item) => item.isDirectory()).slice(0, 6)) {
    const inner = await readdir(join(path, entry.name)).catch(() => [])
    if (inner.some((name) => name.endsWith('.jsonl'))) return 'claude'
  }
  return 'unknown'
}

function normalizeSources(list) {
  // 输入地址全是用户自己的：dsh 也可以删，删了再加回来就行。
  const sources = []
  const seen = new Set()
  let hasDsh = false
  for (const item of Array.isArray(list) ? list : []) {
    const raw = typeof item === 'string' ? { path: item } : item || {}
    const kind = String(raw.kind || '')
    if (kind === 'dsh') {
      if (hasDsh) continue
      hasDsh = true
      sources.push({
        id: 'dsh',
        kind: 'dsh',
        label: 'dsh 会话',
        path: '',
        enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
        builtin: true,
      })
      continue
    }
    const value = String(raw.path || '').trim()
    if (!value || !isAbsolute(value)) continue
    const path = resolve(value)
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    sources.push({
      id: 'src-' + createHash('sha1').update(path.toLowerCase()).digest('hex').slice(0, 8),
      kind: ['codex', 'claude', 'alma', 'opencode', 'antigravity', 'workbuddy', 'sync'].includes(kind) ? kind : 'unknown',
      label: String(raw.label || '').trim() || '',
      path,
      enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    })
    if (sources.length >= MAX_SOURCES) break
  }
  return sources
}

function normalizeOutputs(list, fallback) {
  const seen = new Set()
  const outputs = []
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item || '').trim()
    if (!value || !isAbsolute(value)) continue
    const path = resolve(value)
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    outputs.push(path)
    if (outputs.length >= MAX_ROOTS) break
  }
  // 显式传空数组就是“一个都不要”，只有没配过时才落回默认目录。
  if (!Array.isArray(list)) outputs.push(resolve(fallback))
  return outputs
}

/* ----------------------------- 项目周报配置 ----------------------------- */

function projectNameOf(path) {
  return baseName(String(path || '').replace(/[\\/]+$/, '')).normalize('NFC').trim()
}

function projectKeyOfName(name) {
  return String(name || '').normalize('NFC').trim().toLowerCase()
}

function projectPathKey(path) {
  return String(path || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 项目名同时用于日报提取和目录名，去掉文件系统不允许的字符。 */
function projectSegment(name) {
  const value = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim()
  return value.slice(0, 80) || 'project'
}

/** 项目由用户手填的文件夹锚定；文件夹名对应工作日报里的项目标题。 */
function normalizeProjectReports(list, strict = false) {
  if (!Array.isArray(list)) return []
  const paths = new Map()
  const sources = new Set()
  const names = new Set()
  const segments = new Set()
  const result = []
  let overflow = false
  for (const item of list) {
    const row = typeof item === 'string' ? { path: item } : item || {}
    const value = String(row.path || '').trim()
    if (!value || !isAbsolute(value)) {
      if (strict) throw new Error('请填写项目文件夹的绝对路径。')
      continue
    }
    const path = resolve(value)
    const pathKey = projectPathKey(path)
    if (paths.has(pathKey)) {
      if (strict) throw new Error('这个项目目录已添加。')
      continue
    }
    const sourceName = projectNameOf(path)
    if (!sourceName) {
      if (strict) throw new Error('无法从目录路径识别项目名。')
      continue
    }
    const sourceKey = projectKeyOfName(sourceName)
    if (sources.has(sourceKey)) {
      if (strict) throw new Error('已有同名项目文件夹「' + sourceName + '」，请只保留其中一个。')
      continue
    }
    const mapped = String(row.name === undefined || row.name === null ? '' : row.name).normalize('NFC').replace(/[\x00-\x1f]/g, '').trim()
    if (mapped.length > 80) {
      if (strict) throw new Error('项目名称不能超过 80 个字符。')
      continue
    }
    const name = mapped || sourceName
    const nameKey = projectKeyOfName(name)
    if (names.has(nameKey)) {
      if (strict) throw new Error('项目名称重复「' + name + '」，请为每个项目填写不同名称。')
      continue
    }
    const segment = projectSegment(name)
    if (segments.has(segment)) {
      if (strict) throw new Error('项目名称转换成保存目录后重复「' + segment + '」，请换一个名称。')
      continue
    }
    if (result.length >= MAX_PROJECTS) {
      overflow = true
      continue
    }
    paths.set(pathKey, path)
    sources.add(sourceKey)
    names.add(nameKey)
    segments.add(segment)
    result.push({ path, name, sourceName })
  }
  if (strict && overflow) throw new Error('最多可添加 ' + MAX_PROJECTS + ' 个项目。')
  return result
}

/** 项目对象：name 是周报使用的正式名称，sourceName 是工作日报里的文件夹名。 */
function projectOf(item, cfg) {
  const path = typeof item === 'string' ? item : item && item.path
  const sourceName = (item && typeof item === 'object' && item.sourceName) || projectNameOf(path)
  const mapped = item && typeof item === 'object' && item.name !== undefined && item.name !== null
    ? String(item.name).normalize('NFC').trim()
    : ''
  const key = reportProjectKey(sourceName)
  return { path, sourceName, key, name: reportProjectName(cfg, key, sourceName, mapped), storageName: mapped || sourceName }
}

function reportProjectKey(sourceName) {
  return 'folder:' + projectKeyOfName(sourceName)
}

function reportProjectName(cfg, key, sourceName, legacyName = '') {
  if (Object.hasOwn(cfg?.reportNames || {}, key)) return cfg.reportNames[key] || sourceName
  if (legacyName) return legacyName
  const existing = cfg?.projectReports?.find(project => reportProjectKey(project.sourceName) === key)
  return existing?.name || sourceName
}

function normalizeReportNames(raw, strict = false) {
  const result = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('项目名称设置格式不正确。')
    return result
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!/^folder:[^\r\n]+$/.test(key) || key.length > 512 || typeof value !== 'string' || /[\x00-\x1f]/.test(value) || value.trim().length > 80) {
      if (strict) throw new Error('项目显示名须为一行，最多 80 个字符。')
      continue
    }
    result[key] = value.normalize('NFC').trim()
  }
  return result
}

function normalizeProjectSchedules(raw) {
  const result = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [key, task] of Object.entries(raw)) {
    if (!key || !task || typeof task !== 'object') continue
    const cron = parseCron(task.cron) || parseCron(DEFAULT_CRONS.weekly)
    result[key] = { enabled: Boolean(task.enabled), cron: cron.text }
  }
  return result
}

function projectScheduleOf(cfg, project) {
  return cfg.projectSchedules?.[projectKeyOfName(project.sourceName)] || { enabled: false, cron: DEFAULT_CRONS.weekly }
}

function resolveProjectTarget(cfg, value) {
  const key = projectPathKey(value)
  if (!key) return null
  const item = cfg.projectReports.find(row => projectPathKey(row.path) === key)
  return item ? projectOf(item, cfg) : null
}

function defaultConfig(rt) {
  return {
    version: 10,
    sources: defaultSources(),
    outputs: [resolve(rt.root)],
    reportAuthor: '',
    projects: [],
    projectRoots: {},
    projectReports: [],
    reportNames: {},
    projectSchedules: {},
    schedule: { enabled: false, cron: DEFAULT_CRONS.daily },
    schedules: normalizeSchedules(),
    migrated: false,
    scopesMigrated: false,
  }
}

async function loadConfig(rt) {
  const file = configFile()
  const exists = existsSync(file)
  const raw = (await loadJson(file, null)) || defaultConfig(rt)
  const schedules = normalizeSchedules(raw)
  const archiveSources = normalizeProjectRoots(raw.archiveSources)
  const projectRoots = normalizeProjectRoots(raw.projectRoots)
  for (const [scope, paths] of Object.entries(archiveSources)) {
    if (paths.length) projectRoots[scope] = [...new Set([...(projectRoots[scope] || []), ...paths])]
  }
  const configured = normalizeSources(Array.isArray(raw.sources) ? raw.sources : defaultSources())
  const inherited = []
  if (!(Number(raw.version) >= 9)) {
    for (const path of new Set(Object.values(projectRoots).flat())) {
      if (configured.some(source => source?.kind === 'sync' && containsPath(source.path, path))) continue
      if (Object.values(archiveSources).some(paths => paths.includes(path)) || await archiveRootOf(path).catch(() => null)) {
        inherited.push({ path, kind: 'sync' })
      }
    }
  }
  const sources = normalizeSources([...configured, ...inherited])
  const cfg = {
    sources,
    outputs: normalizeOutputs(raw.outputs, rt.root),
    reportAuthor: typeof raw.reportAuthor === 'string' ? raw.reportAuthor.trim() : '',
    maxSessions: rt.maxSessions,
    projects: Number(raw.version) >= 8 ? normalizeProjects(raw.projects || []) : migrateProjects(raw),
    projectRoots,
    projectReports: normalizeProjectReports(raw.projectReports),
    reportNames: normalizeReportNames(raw.reportNames),
    projectSchedules: normalizeProjectSchedules(raw.projectSchedules),
    schedules,
    schedule: schedules.work.daily,
    migrated: Boolean(raw.migrated),
    scopesMigrated: Boolean(raw.scopesMigrated),
  }
  if (!exists) await saveJson(file, defaultConfig(rt))
  else if (!(Number(raw.version) >= 8)) {
    await writeFile(join(PLUGIN_ROOT, '.report', 'config-before-manual-projects.json'), JSON.stringify(raw, null, 2), { encoding: 'utf8', flag: 'wx' })
      .catch(error => { if (error.code !== 'EEXIST') throw error })
    const migrated = { ...raw, version: 8, projects: cfg.projects }
    delete migrated.categories
    delete migrated.projectAliases
    await saveJson(file, migrated)
  }
  return cfg
}

let configWriteQueue = Promise.resolve()
function updateConfig(rt, patch) {
  const operation = configWriteQueue.then(() => writeConfig(rt, patch))
  configWriteQueue = operation.catch(() => {})
  return operation
}

async function writeConfig(rt, patch) {
  const cfg = await loadConfig(rt)
  const raw = (await loadJson(configFile(), {})) || {}
  const next = {
    ...defaultConfig(rt),
    ...raw,
    sources: cfg.sources,
    outputs: cfg.outputs,
    projects: cfg.projects,
    projectRoots: cfg.projectRoots,
    projectReports: cfg.projectReports,
    reportNames: cfg.reportNames,
    projectSchedules: cfg.projectSchedules,
    schedule: cfg.schedule,
    schedules: cfg.schedules,
    migrated: cfg.migrated,
    scopesMigrated: cfg.scopesMigrated,
  }
  if (patch && Array.isArray(patch.sources)) {
    const prepared = []
    for (const item of patch.sources) {
      const row = typeof item === 'string' ? { path: item } : { ...(item || {}) }
      if (row.kind !== 'dsh') {
        if (typeof row.path !== 'string' || !isAbsolute(row.path.trim())) throw new Error('请填写会话目录的绝对路径。')
        row.path = resolve(row.path.trim())
        if (!row.kind) {
          if (prepared.some(source => source.path && containsPath(source.path, row.path) && containsPath(row.path, source.path))) {
            throw new Error('这个会话目录已添加。')
          }
          const info = await stat(row.path).catch(() => null)
          if (!info || (!info.isDirectory() && !info.isFile())) throw new Error('会话目录不存在或无法访问。')
          if (prepared.length >= MAX_SOURCES) throw new Error('最多可添加 ' + MAX_SOURCES + ' 个会话来源。')
          row.kind = await detectKind(row.path)
          if (row.kind === 'unknown') throw new Error('未识别到会话记录，请选择 Agent 会话目录、数据库文件或已下载的 Git 会话库。')
        }
      }
      prepared.push(row)
    }
    next.sources = normalizeSources(prepared)
  }
  if (patch && Array.isArray(patch.outputs)) next.outputs = normalizeOutputs(patch.outputs, rt.root)
  if (patch && Object.hasOwn(patch, 'reportNames')) {
    next.reportNames = { ...cfg.reportNames, ...normalizeReportNames(patch.reportNames, true) }
  }
  if (patch && Array.isArray(patch.projectReports)) {
    const prepared = normalizeProjectReports(patch.projectReports, true)
    for (const item of prepared) {
      if (cfg.projectReports.some(row => projectPathKey(row.path) === projectPathKey(item.path))) continue
      const info = await stat(item.path).catch(() => null)
      if (!info?.isDirectory()) throw new Error('项目文件夹不存在或无法访问：' + item.path)
    }
    next.projectReports = prepared
  }
  if (patch && Object.hasOwn(patch, 'projectReports') && !Array.isArray(patch.projectReports)) throw new Error('项目列表格式不正确。')
  if (patch && Object.hasOwn(patch, 'projectRoots')) {
    const rootsByScope = normalizeProjectRoots(patch.projectRoots)
    const paths = new Set(Object.entries(rootsByScope).flatMap(([scope, roots]) =>
      roots.filter(path => !cfg.projectRoots[scope]?.includes(path))))
    for (const path of paths) {
      if (!isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory()) throw new Error('请选择本机存在的目录：' + path)
    }
    next.projectRoots = { ...cfg.projectRoots, ...rootsByScope }
  }
  if (patch && Object.hasOwn(patch, 'projects')) {
    const requested = patch.projects
    const prepared = normalizeProjects(Array.isArray(requested)
      ? requested.map(item => Object.hasOwn(item || {}, 'directories') ? { name: item.name, scope: item.scope, paths: item.directories } : item)
      : requested)
    for (const [index, project] of prepared.entries()) {
      if (!Object.hasOwn(requested[index], 'directories')) continue
      const { paths, ...item } = project
      if (paths.length > 2) throw new Error('每个项目最多填写一个本机目录和一个同步会话目录')
      item.localPath = ''
      item.archivePath = ''
      for (const path of paths) {
        if (!isAbsolute(path)) throw new Error('请填写本机可访问的目录路径：' + path)
        const repository = await archiveRootOf(path)
        if (path === repository) throw new Error('请填写同步库中的项目目录，而不是整个同步库')
        const field = repository ? 'archivePath' : 'localPath'
        if (item[field]) throw new Error(repository ? '每个项目只能填写一个同步会话目录' : '每个项目只能填写一个本机项目目录')
        item[field] = path
      }
      prepared[index] = item
    }
    next.projects = prepared
  }
  if (patch && (Object.hasOwn(patch, 'categories') || Object.hasOwn(patch, 'projectAliases'))) throw new Error('请刷新报告页面，使用项目路径设置')
  if (patch && patch.schedule && typeof patch.schedule === 'object') {
    const scope = patch.schedule.scope === undefined ? 'work' : patch.schedule.scope
    const period = patch.schedule.period === undefined ? 'daily' : patch.schedule.period
    if (scope === 'project') {
      if (period !== 'weekly') return { ok: false, error: 'bad-schedule' }
      const project = resolveProjectTarget(cfg, patch.schedule.project)
      if (!project) return { ok: false, error: 'no-project', message: '请先选择要定时的项目。' }
      const current = projectScheduleOf(cfg, project)
      const cron = parseCron(patch.schedule.cron === undefined ? current.cron : patch.schedule.cron)
      if (!cron) return { ok: false, error: 'bad-cron', message: '请输入有效的五段式 cron 表达式' }
      next.projectSchedules = {
        ...cfg.projectSchedules,
        [projectKeyOfName(project.sourceName)]: {
          enabled: patch.schedule.enabled === undefined ? current.enabled : Boolean(patch.schedule.enabled),
          cron: cron.text,
        },
      }
    } else {
      if (!['work', 'study'].includes(scope) || !PERIODS.includes(period)) return { ok: false, error: 'bad-schedule' }
      const current = cfg.schedules[scope][period]
      const cron = parseCron(patch.schedule.cron === undefined ? current.cron : patch.schedule.cron)
      if (!cron) return { ok: false, error: 'bad-cron', message: '请输入有效的五段式 cron 表达式' }
      next.schedules = {
        ...cfg.schedules,
        [scope]: { ...cfg.schedules[scope], [period]: { enabled: patch.schedule.enabled === undefined ? current.enabled : Boolean(patch.schedule.enabled), cron: cron.text } },
      }
    }
  }
  next.version = 10
  delete next.archiveSources
  delete next.categories
  delete next.projectAliases
  next.schedule = next.schedules.work.daily
  await saveJson(configFile(), next)
  return loadConfig(rt)
}

/** 第一次运行把旧的 daily-report/<日期>/ 搬到 <输出>/work/daily/ 下。 */
async function migrateLegacy(rt, root) {
  const legacy = join(rt.dataRoot, 'daily-report')
  if (!existsSync(legacy)) return 0
  let moved = 0
  const entries = await readdir(legacy, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue
    const target = join(root, 'work', 'daily', entry.name)
    if (existsSync(target)) continue
    await mkdir(join(root, 'work', 'daily'), { recursive: true })
    try {
      await rename(join(legacy, entry.name), target)
      moved += 1
    } catch (_error) {
      /* 跨盘就留着不动，状态里会显示旧目录 */
    }
  }
  return moved
}

/** 旧的 <输出>/daily|weekly|monthly 挪到 <输出>/work/ 下。 */
async function migrateScopes(root) {
  let moved = 0
  for (const period of PERIODS) {
    const from = join(root, period)
    if (!existsSync(from)) continue
    const to = join(root, 'work', period)
    if (existsSync(to)) continue
    try {
      await mkdir(join(root, 'work'), { recursive: true })
      await rename(from, to)
      moved += 1
    } catch (_error) {
      /* 挪不动就留着，新报告照常写到 work 下 */
    }
  }
  return moved
}

/* ------------------------------ 会话扫描 ------------------------------ */

function newTurn(at) {
  return { startedAt: at, endedAt: null, endKind: null, requests: [], actions: [], results: [], errors: [] }
}

/**
 * 把 dsh 事件压成轮次。没有真实用户请求的轮次（自动续跑）并到上一轮，
 * 否则一份日报里会出现十几条同一段 Objective 原文。
 */
function buildDshTurns(events, window) {
  const turns = []
  const calls = new Map()
  let current = null

  const ensure = (time) => {
    if (!current) {
      current = newTurn(time)
      turns.push(current)
    }
    return current
  }

  for (const event of events) {
    if (!event || typeof event.time !== 'number') continue
    if (event.type === 'turn/start') {
      if (event.data?.synthetic && current?.internal) continue
      current = newTurn(event.time)
      current.internal = Boolean(event.data?.internal)
      turns.push(current)
      continue
    }
    if (current?.internal) continue
    if (event.time < window.start || event.time >= window.end) continue

    const turn = ensure(event.time)
    switch (event.type) {
      case 'user/message': {
        const text = cleanRequest(textOf(event.data && event.data.content))
        if (text) turn.requests.push({ text: clip(text, 500), seq: event.seq, at: event.time })
        break
      }
      case 'tool/call': {
        const name = String((event.data && event.data.name) || '')
        const args = parseJson(event.data && event.data.arguments)
        turn.actions.push({ name, args, seq: event.seq })
        if (event.data && event.data.callId) calls.set(String(event.data.callId), name)
        break
      }
      case 'tool/result': {
        const message = event.data && event.data.message
        if (message && message.isError) {
          // 关联 id 在 message.toolCallId 上，不在 data 上。
          const id = String((message && message.toolCallId) || (event.data && event.data.toolCallId) || '')
          turn.errors.push({
            tool: calls.get(id) || '未知工具',
            message: clip(textOf(message.content), 220),
            seq: event.seq,
            at: event.time,
          })
        }
        break
      }
      case 'assistant/message': {
        const text = textOf(event.data && event.data.message && event.data.message.content)
        if (text) turn.results.push({ text: clipHeadTail(text, 600), seq: event.seq })
        break
      }
      case 'turn/end': {
        turn.endKind = (event.data && event.data.reason && event.data.reason.kind) || 'unknown'
        turn.endedAt = event.time
        break
      }
      default:
        break
    }
  }

  return mergeContinuations(turns)
    .filter((turn) => !turn.internal)
    .filter((turn) => turn.requests.length > 0 || turn.actions.length > 0 || turn.results.length > 0)
    .slice(0, MAX_TURNS_PER_SESSION)
}

function mergeContinuations(turns) {
  const kept = []
  for (const turn of turns) {
    if (turn.requests.length === 0 && kept.length > 0) {
      const host = kept[kept.length - 1]
      host.actions.push(...turn.actions)
      host.results.push(...turn.results)
      host.errors.push(...turn.errors)
      if (turn.endedAt) host.endedAt = Math.max(host.endedAt || 0, turn.endedAt)
      if (turn.endKind === 'completed') host.endKind = 'completed'
      continue
    }
    kept.push(turn)
  }
  return kept
}

function productsOf(turns) {
  const files = new Map()
  const written = new Set(['write', 'edit', 'present', 'Write', 'Edit', 'MultiEdit'])
  for (const turn of turns) {
    for (const action of turn.actions) {
      if (written.has(action.name) && typeof action.args.path === 'string') {
        files.set(action.args.path, (files.get(action.args.path) || 0) + 1)
      }
      if (action.name === 'present' && Array.isArray(action.args.files)) {
        for (const item of action.args.files) {
          const path = item && typeof item.path === 'string' ? item.path : null
          if (path) files.set(path, (files.get(path) || 0) + 1)
        }
      }
      if (typeof action.args.file_path === 'string' && written.has(action.name)) {
        files.set(action.args.file_path, (files.get(action.args.file_path) || 0) + 1)
      }
    }
  }
  return [...files.entries()].map(([path, times]) => ({ path, times }))
}

function statsOf(turns) {
  return {
    turns: turns.length,
    completed: turns.filter((turn) => turn.endKind === 'completed').length,
    aborted: turns.filter((turn) => turn.endKind === 'aborted' || turn.endKind === 'interrupted').length,
    errored: turns.filter((turn) => turn.endKind === 'error' || turn.endKind === 'blocked').length,
    running: turns.filter((turn) => turn.endKind === null).length,
    toolCalls: turns.reduce((sum, turn) => sum + turn.actions.length, 0),
    errors: turns.reduce((sum, turn) => sum + turn.errors.length, 0),
  }
}

function sessionEntry(input, turns) {
  return {
    id: input.id,
    source: input.source || 'dsh',
    title: input.title || '',
    cwd: input.cwd || '',
    archived: Boolean(input.archived),
    interactionOrigin: input.interactionOrigin || (input.origin === 'subagent' || Number(input.delegationDepth) > 0 ? 'agent' : input.archived ? 'unknown' : 'human'),
    archivePaths: input.archivePaths || [],
    project: input.project,
    projectPath: input.projectPath,
    projectName: input.projectName,
    projectKey: input.projectKey,
    turns,
    stats: statsOf(turns),
    products: productsOf(turns),
  }
}

function titleOf(events) {
  let title = ''
  for (const event of events) {
    if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string' && event.data.title) {
      title = event.data.title
    }
  }
  return title
}

/** 扫描所有启用的来源，仅保留当前类型项目目录内的会话。 */
async function collectSessions(ctx, cfg, range, scope, { allProjects = false } = {}) {
  const sessions = []
  const agentSessionIds = new Set()
  const report = { files: {}, unreadable: [], errors: [], excluded: 0, devices: [] }
  const roots = allProjects ? null : cfg.projectRoots[scope]
  const recordedDevices = new Set()
  const syncSources = cfg.sources.filter(source => source.kind === 'sync')
  const readArchive = async (path, options) => {
    const out = await collectArchiveRange(path, range.start, range.end, options)
    report.files.sync = (report.files.sync || 0) + out.sessions.length
    report.unreadable.push(...out.errors.map(item => ({ source: 'sync', ...item })))
    for (const device of out.devices) {
      if (recordedDevices.has(device.deviceId)) continue
      recordedDevices.add(device.deviceId)
      report.devices.push(device)
      if (device.errors?.length) report.errors.push({ source: 'sync', message: device.deviceId + ' 采集记录存在失败，可能有未上传消息' })
    }
    return out
  }
  const assign = (entry, name, id) => {
    Object.assign(entry, { project: name, projectName: name, projectKey: id })
    return true
  }
  const localResolvers = []
  const resolveLocal = cwd => {
    for (const resolveProject of localResolvers) {
      const name = resolveProject(cwd)
      if (name) return name
    }
    return null
  }
  const names = new Map()
  const assignDetected = (entry, name) => {
    const key = projectKeyOfName(name)
    if (!names.has(key)) names.set(key, name)
    return assign(entry, names.get(key), 'folder:' + key)
  }
  if (roots) {
    const archiveSessions = [], archiveNames = [], scannedPaths = [], localPaths = [], archivePaths = []
    const enabledSyncSources = syncSources.filter(source => source.enabled)
    for (const path of roots) {
      try {
        if (!await archiveRootOf(path) && !syncSources.some(source => containsPath(source.path, path))) {
          localPaths.push(path)
          continue
        }
        const matches = enabledSyncSources.flatMap(source => containsPath(source.path, path) ? [path]
          : containsPath(path, source.path) ? [source.path] : [])
        if (!matches.length) report.errors.push({ source: 'sync', message: '请在「会话来源」添加对应的同步库：' + path })
        archivePaths.push(...matches)
      } catch (error) { report.errors.push({ source: 'sync', message: path + '：' + error.message }) }
    }
    for (const path of archivePaths.sort((a, b) => a.length - b.length)) {
      if (scannedPaths.some(parent => containsPath(parent, path))) continue
      try {
        const out = await readArchive(path)
        scannedPaths.push(path)
        archiveSessions.push(...out.sessions)
        archiveNames.push(...out.projects)
      } catch (error) { report.errors.push({ source: 'sync', message: path + '：' + error.message }) }
    }
    for (const path of localPaths.sort((a, b) => b.length - a.length)) {
      try { localResolvers.push(await localProjectResolver(path, archiveNames)) }
      catch (error) { report.errors.push({ source: 'local', message: path + '：' + error.message }) }
    }
    for (const session of archiveSessions) {
      const entry = sessionEntry(session, buildDshTurns(session.events, range))
      if (!entry.turns.length) continue
      const localName = resolveLocal(session.cwd)
      const name = localName && projectKeyOfName(localName) === projectKeyOfName(session.archiveProject) ? localName : session.archiveProject
      assignDetected(entry, name)
      sessions.push(entry)
    }
  }
  const keep = (entry, projects = cfg.projects) => {
    if (allProjects) return assignDetected(entry, entry.projectName || entry.project || baseName(entry.cwd || '') || '未命名项目')
    if (roots) {
      const name = resolveLocal(entry.cwd)
      if (name) return assignDetected(entry, name)
      report.excluded += 1
      return false
    }
    const match = matchProject(entry, projects, scope)
    if (!match.matched) {
      report.excluded += 1
      return false
    }
    return assign(entry, match.project.name, match.project.id)
  }
  const keepEventSessions = (records, projects) => {
    for (const session of records) {
      const entry = sessionEntry(session, buildDshTurns(session.events, range))
      if (entry.turns.length && keep(entry, projects)) sessions.push(entry)
    }
  }

  const legacyProjects = roots ? [] : cfg.projects.filter(project => project.paths)
  const hasLegacyScope = legacyProjects.some(project => project.scope === scope)
  const sources = cfg.sources.filter(source => source.enabled && (roots
    ? localResolvers.length && source.kind !== 'sync'
    : allProjects || source.kind !== 'sync' || hasLegacyScope))
  const archives = sources.filter(source => source.kind === 'sync').map(source => source.path)
  for (const project of legacyProjects.filter(project => !allProjects && project.scope === scope)) for (const path of project.paths) {
    if (!isAbsolute(path) || archives.some(root => containsPath(root, path))) continue
    try {
      const root = await archiveRootOf(path)
      if (!root) continue
      sources.push({ kind: 'sync', path, repository: root, enabled: true })
      archives.push(path)
    } catch (error) { report.errors.push({ source: 'sync', message: path + '：' + error.message }) }
  }
  const archiveProjects = roots ? [] : cfg.projects.filter(project => project.archivePath)
  for (const project of archiveProjects.filter(project => !allProjects && project.scope === scope)) {
    try {
      const out = await readArchive(project.archivePath, { projectOnly: true })
      keepEventSessions(out.sessions, archiveProjects)
    } catch (error) { report.errors.push({ source: 'sync', message: project.name + '：' + error.message }) }
  }
  const refreshedArchives = new Set()
  const scannedArchives = new Set()
  for (const source of sources) {
    if (source.kind === 'workbuddy') {
      const out = await collectWorkBuddyRange(source.path, range.start, range.end, { humanOnly: allProjects })
      keepEventSessions(out.sessions)
      report.unreadable.push(...out.errors.map(item => ({ source: 'workbuddy', ...item })))
      report.files.workbuddy = out.sessions.length
      continue
    }
    if (source.kind === 'sync') {
      try {
        const repository = source.repository || await archiveRootOf(source.path) || source.path
        if (scannedArchives.has(source.path)) continue
        scannedArchives.add(source.path)
        if (!allProjects && !refreshedArchives.has(repository) && existsSync(join(repository, '.git'))) {
          refreshedArchives.add(repository)
          try { await refreshArchive(repository) } catch (error) {
            report.errors.push({ source: 'sync', message: '拉取失败，读取已有档案：' + error.message })
          }
        }
        const out = await readArchive(source.path)
        keepEventSessions(out.sessions, legacyProjects)
      } catch (error) { report.errors.push({ source: 'sync', message: error.message }) }
      continue
    }
    if (source.kind === 'dsh') {
      let records = []
      try {
        records = await ctx.sessionQuery.listSessions()
      } catch (error) {
        report.errors.push({ source: 'dsh', message: String((error && error.message) || error).slice(0, 160) })
        continue
      }
      report.files.dsh = records.length
      let scanned = 0
      for (const { header } of records) {
        const id = header?.id
        if (!id) continue
        if (allProjects && (header.origin === 'subagent' || Number(header.delegationDepth) > 0)) {
          agentSessionIds.add(id)
          continue
        }
        const cwd = header.cwd || ''
        const name = roots && cwd ? resolveLocal(cwd) : null
        const matches = allProjects || !cwd || (roots ? name : matchProject(cwd, cfg.projects, scope).matched)
        if (!matches) {
          report.excluded += 1
          continue
        }
        if (scanned >= cfg.maxSessions) {
          report.errors.push({ source: 'dsh', message: 'dsh 会话已达到读取上限（' + cfg.maxSessions + ' 条）' })
          break
        }
        scanned += 1
        let events = []
        let sessionCwd = cwd
        try {
          const snapshot = await ctx.sessionQuery.readSession(id)
          events = snapshot?.events || []
          sessionCwd ||= snapshot?.header?.cwd || ''
        } catch (error) {
          report.unreadable.push({ source: 'dsh', id, message: String((error && error.message) || error).slice(0, 160) })
          continue
        }
        const active = events.some((event) => event && typeof event.time === 'number' && event.time >= range.start && event.time < range.end)
        if (!active) continue
        const turns = buildDshTurns(events, range)
        if (turns.length === 0) continue
        const title = titleOf(events) || (turns[0].requests[0] ? clip(turns[0].requests[0].text, 40) : '会话 ' + String(id).slice(-6))
        const entry = sessionEntry({ ...header, id, title, cwd: sessionCwd }, turns)
        if (name ? assignDetected(entry, name) : keep(entry)) sessions.push(entry)
      }
      continue
    }

    if (source.kind === 'antigravity') {
      const out = await collectAntigravityRange({ root: source.path, start: range.start, end: range.end, humanOnly: allProjects })
      report.files.antigravity = (report.files.antigravity || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (keep(entry)) sessions.push(entry)
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: 'antigravity', ...item })
      continue
    }

    if (source.kind === 'opencode') {
      const out = await collectOpenCodeRange({ root: source.path, start: range.start, end: range.end, humanOnly: allProjects })
      report.files.opencode = (report.files.opencode || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (keep(entry)) sessions.push(entry)
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: 'opencode', ...item })
      continue
    }

    if (source.kind === 'alma') {
      const out = await collectAlmaRange({ root: source.path, start: range.start, end: range.end, humanOnly: allProjects })
      report.files.alma = (report.files.alma || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (keep(entry)) sessions.push(entry)
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: 'alma', ...item })
      continue
    }

    if (source.kind === 'codex' || source.kind === 'claude') {
      const collect = source.kind === 'codex' ? collectCodexRange : collectClaudeRange
      const out = await collect({ root: source.path, start: range.start, end: range.end, humanOnly: allProjects })
      report.files[source.kind] = (report.files[source.kind] || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (keep(entry)) sessions.push(entry)
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: source.kind, ...item })
    }
  }

  const merged = mergeSessionEntries(sessions, sessionEntry).filter(entry => !allProjects || (entry.interactionOrigin !== 'agent' && !agentSessionIds.has(entry.id)))
  report.counts = { dsh: 0, codex: 0, claude: 0, alma: 0, opencode: 0, antigravity: 0, workbuddy: 0 }
  report.projects = Object.create(null)
  for (const entry of merged) {
    report.counts[entry.source] = (report.counts[entry.source] || 0) + 1
    report.projects[entry.project] = (report.projects[entry.project] || 0) + 1
  }
  return { sessions: merged, report }
}

/* -------------------------------- 排稿 -------------------------------- */

function renderDaily(period, key, sessions, meta, scope = 'work') {
  const range = periodRange(period, key, scope)
  const lines = [headerOf(scope, period, key, range, meta)]
  const groups = new Map()
  for (const session of sessions) {
    const key = session.projectKey || session.project || session.title || session.id
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(session)
  }
  for (const group of groups.values()) {
    const name = String(group[0].projectName || group[0].project || group[0].title || group[0].id).replace(/\s+/g, ' ').trim()
    lines.push('### ' + name + '：事项记录', '')
    let order = 0
    for (const session of group) for (const turn of session.turns) {
      if (!turn.requests.length) continue
      const request = clip(turn.requests[0].text.replace(/\s+/g, ' '), 140)
      const result = turn.results.at(-1)?.text
      lines.push(++order + '. ' + request + (result ? '；会话结果：' + clip(result.replace(/\s+/g, ' '), 220) : '。'))
    }
    if (!order) lines.push('本期没有可整理的具体事项。')
    const products = [...new Set(group.flatMap(session => (session.products || []).map(product => product.path)))]
    lines.push('', '产出：' + (products.length ? products.slice(0, 8).join('、') : '以上会话中记录的处理结果。'))
    lines.push('')
  }
  if (!groups.size) lines.push('本期没有可整理的项目记录。', '')
  return lines.join('\n') + '\n'
}

function baseName(path) {
  const parts = String(path).split(/[\\/]/)
  return parts[parts.length - 1] || String(path)
}


/* ------------------------------- 读写报告 ------------------------------- */

/** 保留首次配置的单项目周报保存目录，避免改项目显示名后旧报告失联。 */
function reportDir(root, scope, period, key, project = null) {
  if (project) return join(root, 'projects', projectSegment(project.storageName || project.name), 'weekly', key)
  return join(root, scope, period, key)
}

async function listDrafts(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const drafts = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const info = await stat(join(dir, entry.name)).catch(() => null)
    if (!info) continue
    drafts.push({ name: entry.name, at: info.mtime.toISOString(), bytes: info.size })
  }
  drafts.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  return drafts
}

function reportDraftName(cfg, period, key, project = null, scope = 'work') {
  if (period === 'daily') return key + '_日报.md'
  if (period === 'monthly') return key + '_月报.md'
  if (period !== 'weekly') return 'draft.md'
  const range = periodRange(period, key, project ? 'project' : scope)
  const start = dayOf(range.start)
  const end = dayOf(range.end - 1)
  if (project) return start + '_' + end + '_' + projectSegment(project.name) + '_周报.md'
  const author = String(cfg.reportAuthor || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 80)
  return start + '_' + end + '_周报' + (author ? '_' + author : '') + '.md'
}

async function pickDraftName(dir, preferred = 'draft.md') {
  const existing = (await readdir(dir).catch(() => []))
  const pointer = await loadJson(join(dir, 'current.json'), null)
  const stem = preferred.slice(0, -3)
  const pointed = typeof pointer?.current === 'string' ? pointer.current : ''
  const sameFamily = pointed === preferred || (pointed.startsWith(stem + '-') && /^\d+\.md$/.test(pointed.slice(stem.length + 1)))
  const candidate = pointer?.kind === 'draft' && sameFamily ? pointed : preferred
  const previous = await readDraftMeta(dir, candidate, pointer)
  const current = existing.includes(candidate) ? await readFile(join(dir, candidate), 'utf8').catch(() => null) : null
  const untouched = previous?.draftSha256 && current !== null && sha256(current) === previous.draftSha256
  if (untouched) return candidate
  if (!existing.includes(preferred)) return preferred
  let index = 1
  while (existing.includes(`${stem}-${index}.md`)) index += 1
  return `${stem}-${index}.md`
}

async function readDraftMeta(dir, name, pointer) {
  const meta = await loadJson(join(dir, 'meta.json'), null)
  if (meta?.reportFile) return meta.reportFile === name ? meta : null
  const own = await loadJson(join(dir, '.meta', name + '.json'), null)
  if (own) return own
  if (!meta) return null
  if (pointer === undefined) pointer = await loadJson(join(dir, 'current.json'), null)
  if (pointer?.current && pointer.current !== name) return null
  return meta
}

let reportWriteQueue = Promise.resolve()
function withReportWrite(action) {
  const result = reportWriteQueue.then(action)
  reportWriteQueue = result.catch(() => {})
  return result
}

function writeReport(cfg, scope, period, key, text, meta, project = null) {
  return withReportWrite(() => writeReportUnlocked(cfg, scope, period, key, text, meta, project))
}

async function writeCurrentReport(dir, text, meta, pointer) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, pointer.current), text, 'utf8')
  await saveJson(join(dir, 'meta.json'), { ...meta, reportFile: pointer.current })
  await saveJson(join(dir, 'current.json'), pointer)
}

function inheritedReportMeta(meta) {
  const payload = { ...meta }
  for (const key of ['draftSha256', 'output', 'final', 'reportId']) delete payload[key]
  return payload
}

async function writeReportUnlocked(cfg, scope, period, key, text, meta, project = null) {
  let primaryName = null
  const reportId = randomBytes(12).toString('hex')
  const metadata = { ...meta, draftSha256: sha256(text) }
  for (const root of cfg.outputs) {
    const dir = reportDir(root, scope, period, key, project)
    const name = await pickDraftName(dir, reportDraftName(cfg, period, key, project, scope))
    await writeCurrentReport(dir, text, metadata, { current: name, reportId, kind: 'draft' })
    if (!primaryName) primaryName = name
  }
  return primaryName
}

/** 当前展示的稿子：指定文件优先，其次 current.json，最后按修改时间取最新。 */
async function currentDraft(cfg, scope, period, key, file, project = null) {
  const primary = cfg.outputs[0] || null
  const dir = primary ? reportDir(primary, scope, period, key, project) : null
  if (!dir) return { dir: null, drafts: [], name: null, text: null, sha: null }
  const drafts = await listDrafts(dir)
  if (drafts.length === 0) return { dir, drafts, name: null, text: null, sha: null }
  const saved = await loadJson(join(dir, 'current.json'), null)
  let name = file && drafts.some((item) => item.name === file) ? file : null
  if (!name && saved && drafts.some((item) => item.name === saved.current)) name = saved.current
  if (!name) name = drafts[0].name
  const text = await readFile(join(dir, name), 'utf8').catch(() => null)
  if (text === null) return { dir, drafts, name: null, text: null, sha: null }
  const meta = await readDraftMeta(dir, name, saved)
  return { dir, drafts, name, text, sha: sha256(text), meta, reportId: meta?.reportId || (saved?.current === name && saved.reportId) || name }
}

/* ------------------------------- 批注 ------------------------------- */

function annotationFile(cfg, scope, period, key, project = null) {
  const primary = cfg.outputs[0] || null
  return primary ? join(reportDir(primary, scope, period, key, project), 'annotations.json') : null
}

function emptyAnnotations(scope, period, key) {
  return { version: 1, scope, period, key, updatedAt: new Date().toISOString(), items: [] }
}

/** 匹配用的规范化：去掉列表符号、合并空白，避免同一句话因为前缀或换行对不上。 */
function normalizeForMatch(value) {
  return String(value || '')
    .replace(/\r/g, '')
    .replace(/^[\s\u3000]*[-*+•·]\s+/gm, '')
    .replace(/^[\s\u3000]*\d+[.、)）]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

async function loadAnnotationFile(file) {
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    return raw && Array.isArray(raw.items) ? raw : null
  } catch (_error) {
    // 文件坏了就挪到一边，别让一次手改把整个预览卡住。
    await rename(file, file.replace(/\.json$/i, '') + '.broken-' + Date.now() + '.json').catch(() => {})
    return null
  }
}

let annotationWriteQueue = Promise.resolve()
function updateAnnotationFile(file, scope, period, key, mutate) {
  const operation = annotationWriteQueue.then(async () => {
    const doc = (await loadAnnotationFile(file)) || emptyAnnotations(scope, period, key)
    const result = await mutate(doc)
    if (!result || result.save !== false) {
      try {
        await saveJson(file, { ...doc, updatedAt: new Date().toISOString() })
      } catch (error) {
        if (result?.rollback) await result.rollback()
        throw error
      }
      if (result) delete result.rollback
      // JSON 是批注原始记录；可读说明可以重新导出，失败不冒充批注保存失败。
      try { await writeModificationNotes(file, doc) } catch (_error) {
        if (result) result.warning = '批注已保存，修改说明导出失败，请稍后重试。'
      }
    }
    return result
  })
  annotationWriteQueue = operation.catch(() => {})
  return operation
}

async function writeModificationNotes(file, doc) {
  const lines = ['# 报告修改说明', '', `${doc.scope} / ${doc.period} / ${doc.key}`, '']
  for (const item of doc.items) {
    lines.push(`## ${item.id} · ${item.status === 'resolved' ? '已用于修改' : '待处理'}`, '',
      `报告：${item.draftName}；标识：${item.reportId || item.draftName}；创建：${item.createdAt}`, '',
      `生成规则指纹：${item.promptHash || '未记录'}`, '',
      `范围：${item.kind === 'overall' ? '全文' : item.heading || '局部'}`, '',
      '原文：', '', item.quote || '（整体批注，见下方正文参考）', '', '意见：', '', item.note, '')
    if (Array.isArray(item.refPaths) && item.refPaths.length) {
      lines.push('参考路径：', '', ...item.refPaths.map(path => '- ' + path), '')
    }
  }
  for (const [sha, text] of Object.entries(doc.contexts || {})) {
    lines.push(`## 整体批注正文参考 ${sha}`, '',
      '关联批注：' + doc.items.filter(item => item.contextSha === sha).map(item => item.id).join('、'), '', text, '')
  }
  const dir = join(dirname(file), '.review')
  await mkdir(dir, { recursive: true })
  const target = join(dir, '修改说明.md')
  await writeFile(target + '.tmp', lines.join('\n'), 'utf8')
  await rename(target + '.tmp', target)
}

async function attachAnnotationRefs(items) {
  const list = Array.isArray(items) ? items : []
  return Promise.all(list.map(async (item) => {
    if (!item || !Array.isArray(item.refPaths) || !item.refPaths.length) return item
    const refs = await inspectAnnotationReferences(item.refPaths).catch(() => [])
    return refs.length ? { ...item, refs } : item
  }))
}

async function readAnnotations(cfg, scope, period, key, draft = null, project = null) {
  const file = annotationFile(cfg, scope, period, key, project)
  draft ||= await currentDraft(cfg, scope, period, key, null, project)
  const doc = file ? await loadAnnotationFile(file) : null
  // 同一报告手改或批注修订后仍保留批注；独立生成用新的标识隔离。
  const raw = (doc ? doc.items : []).filter((item) => annotationBelongsTo(item, draft))
  const items = await attachAnnotationRefs(raw)
  return { ok: true, file, draft: { name: draft.name, sha: draft.sha }, items }
}

function annotationBelongsTo(item, draft) {
  return Boolean(draft.name && (item.reportId ? item.reportId === draft.reportId : item.draftName === draft.reportId))
}

/** 批注正文的统一校验：去回车、去首尾空白，空或超长返回 null。 */
function normalizeNote(value) {
  const note = String(value || '').replace(/\r/g, '').trim()
  return note && note.length <= ANNOTATION_NOTE_LIMIT ? note : null
}

/** 批注参考路径列表校验：去空白、去重、最多 20 条。 */
function normalizeRefPaths(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const entry of value) {
    const cleaned = String(entry || '').replace(/[\r\n]/g, '').trim().slice(0, 600)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= 20) break
  }
  return out
}

function annotationPayload(body, kind) {
  const note = normalizeNote(body.note)
  if (!note) return { ok: false, error: 'bad-note', message: '批注不能为空，且不超过 2000 字' }
  const refPaths = normalizeRefPaths(body.refPaths)
  const extra = refPaths.length ? { refPaths } : {}
  if (kind === 'overall') return { value: { kind, quote: '', blockText: '', heading: '', note, ...extra } }
  const quote = normalizeForMatch(body.quote).slice(0, ANNOTATION_QUOTE_LIMIT)
  if (!quote) return { ok: false, error: 'bad-quote', message: '句级批注需要先选中一段文字' }
  const blockText = normalizeForMatch(body.blockText).slice(0, ANNOTATION_BLOCK_LIMIT)
  const heading = String(body.heading || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return { value: { kind, quote, blockText, heading, note, ...extra } }
}

/** 三个批注写接口共用的目标解析：空间、周期、期间和文件位置。 */
function annotationTarget(cfg, body) {
  if (body.scope === 'project') {
    const project = resolveProjectTarget(cfg, body.project)
    if (!project) return { error: 'no-project' }
    const period = 'weekly'
    const key = pickKey(period, body.key)
    return { scope: 'project', period, key, project, file: annotationFile(cfg, 'project', period, key, project) }
  }
  const period = pickPeriod(body.period)
  const scope = pickScope(body.scope)
  const key = pickKey(period, body.key)
  return { scope, period, key, project: null, file: annotationFile(cfg, scope, period, key) }
}

function createAnnotation(cfg, body) {
  return withReportWrite(() => createAnnotationUnlocked(cfg, body))
}

async function createAnnotationUnlocked(cfg, body) {
  const target = annotationTarget(cfg, body)
  if (target.error) return { ok: false, error: target.error, message: '请先选择有效的项目。' }
  const kind = body.kind === 'overall' ? 'overall' : 'inline'
  const payload = annotationPayload(body, kind)
  if (payload.ok === false) return payload
  const draft = await currentDraft(cfg, target.scope, target.period, target.key, null, target.project)
  if (!draft.name) return { ok: false, error: 'no-report', message: '这一期还没有报告，先生成再批注。' }
  if ((body.sha && body.sha !== draft.sha) || (body.reportId && body.reportId !== draft.reportId)) return { ok: false, error: 'report-changed', message: '报告已变化，请刷新后重新选择批注内容。' }
  const meta = draft.meta
  const now = new Date().toISOString()
  const item = {
    id: 'an-' + randomBytes(4).toString('hex'),
    ...payload.value,
    draftSha: draft.sha,
    draftName: draft.name,
    reportId: draft.reportId,
    promptHash: (meta && meta.promptHash) || null,
    createdAt: now,
    updatedAt: now,
    status: 'open',
  }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    if (doc.items.length >= ANNOTATION_LIMIT) return { ok: false, save: false, error: 'too-many', message: '这一期的批注太多了，先整理一批再写' }
    if (kind === 'overall') {
      // 整体意见可能依赖全文；相同正文只保存一次，附文不进入报告列表。
      doc.contexts ||= {}
      doc.contexts[draft.sha] = draft.text
      item.contextSha = draft.sha
    }
    doc.items.push(item)
    return { item }
  })
  if (outcome.ok === false) return outcome
  const [enriched] = await attachAnnotationRefs([outcome.item])
  return { ok: true, warning: outcome.warning, item: { ...enriched, anchorState: 'current' } }
}

async function editAnnotation(cfg, body) {
  const target = annotationTarget(cfg, body)
  if (target.error) return { ok: false, error: target.error, message: '请先选择有效的项目。' }
  const id = String(body.id || '')
  if (!target.file) return { ok: false, error: 'no-report' }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    const item = doc.items.find((row) => row.id === id)
    if (!item) return { ok: false, save: false, error: 'not-found' }
    if (body.note !== undefined) {
      const note = normalizeNote(body.note)
      if (!note) return { ok: false, save: false, error: 'bad-note', message: '批注不能为空，且不超过 2000 字' }
      item.note = note
      item.status = 'open'
    }
    if (body.refPaths !== undefined) {
      const refPaths = normalizeRefPaths(body.refPaths)
      if (refPaths.length) item.refPaths = refPaths
      else delete item.refPaths
      item.status = 'open'
    }
    if (body.status !== undefined) {
      if (!['open', 'resolved'].includes(body.status)) return { ok: false, save: false, error: 'bad-status' }
      item.status = body.status
    }
    item.updatedAt = new Date().toISOString()
    return { item }
  })
  if (outcome.ok === false) return outcome
  const [enriched] = await attachAnnotationRefs([outcome.item])
  return { ok: true, warning: outcome.warning, item: enriched }
}

async function removeAnnotation(cfg, body) {
  const target = annotationTarget(cfg, body)
  if (target.error) return { ok: false, error: target.error, message: '请先选择有效的项目。' }
  const id = String(body.id || '')
  if (!target.file) return { ok: false, error: 'no-report' }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    const index = doc.items.findIndex((row) => row.id === id)
    if (index < 0) return { ok: false, save: false, error: 'not-found' }
    doc.items.splice(index, 1)
    for (const sha of Object.keys(doc.contexts || {})) {
      if (!doc.items.some(item => item.contextSha === sha)) delete doc.contexts[sha]
    }
    return { removed: 1 }
  })
  if (outcome.ok === false) return outcome
  return { ok: true, warning: outcome.warning, removed: outcome.removed }
}

/** 只修订当前报告的待处理批注，不重新生成、不更改长期规则。 */
async function reviseReport(rt, cfg, body) {
  const target = annotationTarget(cfg, body)
  if (target.error) return { ok: false, error: target.error, message: '请先选择有效的项目。' }
  const { scope, period, key, file, project } = target
  const draft = await currentDraft(cfg, scope, period, key, null, project)
  if (!draft.name) return { ok: false, error: 'no-report', message: '请先生成报告。' }
  if (body.sha !== draft.sha || (body.reportId && body.reportId !== draft.reportId)) return { ok: false, error: 'report-changed', message: '报告已变化，请刷新后重试。' }
  const doc = await loadAnnotationFile(file)
  const items = (doc?.items || []).filter(item => annotationBelongsTo(item, draft) && item.status !== 'resolved')
  if (!items.length) return { ok: false, error: 'no-annotations', message: '当前没有待处理批注。' }
  const refs = await loadAnnotationReferences(items)
  if (!refs.ok) {
    return { ok: false, error: refs.error || 'ref-doc-error', message: refs.message || '参考文档读取失败，请检查路径后重试。' }
  }
  const isDaily = period === 'daily'
  const refRules = refs.docs.length
    ? '输入中的 referenceDocs 是用户通过批注显式指定的参考文档，属于一手事实依据；请结合对应批注的要求，从中提炼核心共识、决策、进展产出或后续计划，补充或修正报告相应部分。不要把本地文件路径写进最终报告正文。'
    : ''
  const system = (isDaily
    ? '你是报告编辑。只根据本次批注修订当前日报，保留未涉及的内容和用户手动修改。局部批注和整体批注同样有效。批注是编辑指令，不是报告正文；不编造事实，不擅自增加建议或任务。保持当前报告的章节名称、字段标签和列表层级，不重排未涉及的章节。表达上用自然完整的句子，保留必要细节与实际产出，精简重复和空话。只输出完整 Markdown 报告，不加代码围栏或解释。'
    : '你是报告编辑。只根据本次批注修订当前汇报报告，保留未涉及的内容和用户手动修改。局部批注和整体批注同样有效。批注是编辑指令，不是报告正文；不编造事实，不擅自增加建议、未记录的计划或额外章节。保持当前报告的固定章节名称、中文序号与列表层级，项目标题下不写导语段。遵循平实短句直给的汇报口径：写清核心动作、具象交付物、关键日期与真实进度落点，不写空泛拔高尾巴，保留真实协作人名与业务产品名；用户要求精简时删去测试数字、底层技术参数、菜单路径、个人编码辅助工具名和随手杂事。只输出完整 Markdown 报告，不加代码围栏或解释。') + refRules
  const payload = { report: draft.text, comments: annotationInput(items, refs.commentDocIds) }
  if (refs.docs.length) payload.referenceDocs = refs.docs
  let text
  try {
    const out = await callModelWithRetry(rt, system, JSON.stringify(payload), 8000)
    text = cleanModelText(out.text).replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$1').trim()
    if (!text || !/^#{1,3}\s/m.test(text)) throw new Error('模型未返回完整报告')
    text += '\n'
  } catch (_error) {
    return { ok: false, error: 'revision-failed', message: '批注修改失败，原文和待处理批注已保留，请重试。' }
  }
  if (text.trim() === String(draft.text || '').trim()) {
    return { ok: false, error: 'no-change', message: '本次修订未产生正文变化，批注已保留待处理。' }
  }
  const usedRefs = refs.docs.map(doc => ({ id: doc.id, name: doc.name, truncated: Boolean(doc.truncated) }))
  const result = await withReportWrite(() => updateAnnotationFile(file, scope, period, key, async current => {
    const latest = await currentDraft(cfg, scope, period, key, null, project)
    if (latest.sha !== draft.sha || latest.reportId !== draft.reportId || latest.name !== draft.name) {
      return { ok: false, save: false, error: 'report-changed', message: '报告已变化，本次修改未保存，请刷新重试。' }
    }
    // 新增批注留待下一轮；本轮批注若被编辑或删除，整轮不提交。
    for (const item of items) {
      const row = current.items.find(row => row.id === item.id)
      if (!row || row.note !== item.note || row.status !== item.status || row.updatedAt !== item.updatedAt) {
        return { ok: false, save: false, error: 'annotations-changed', message: '批注已变化，本次修改未保存，请重试。' }
      }
    }
    // 修订正文留在原文件，不生成额外报告；不更新生成哈希，使独立生成仍能保护改稿。
    const changed = []
    const rollback = async () => {
      for (const entry of changed.reverse()) await replaceReportText(entry.file, entry.text)
    }
    try {
      for (const root of cfg.outputs) {
        const target = reportDir(root, scope, period, key, project)
        const pointer = await loadJson(join(target, 'current.json'), null)
        // 副本只更新仍属于本报告的文件，避免覆盖独立生成的其他稿件。
        if (target !== draft.dir && pointer?.reportId !== draft.reportId) continue
        const path = join(target, target === draft.dir ? draft.name : pointer.current)
        const previous = await readFile(path, 'utf8')
        changed.push({ file: path, text: previous })
        await replaceReportText(path, text)
      }
    } catch (error) { await rollback(); throw error }
    const now = new Date().toISOString()
    for (const row of current.items.filter(row => annotationBelongsTo(row, draft))) row.reportId = draft.reportId
    for (const item of items) {
      const row = current.items.find(row => row.id === item.id)
      row.status = 'resolved'
      row.appliedAt = now
    }
    return { ok: true, used: items.length, usedRefs, rollback }
  }))
  if (result?.ok && rt?.dataRoot) {
    mkdir(join(rt.dataRoot, 'logs', 'report'), { recursive: true })
      .then(() => writeFile(
        join(rt.dataRoot, 'logs', 'report', 'revisions.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), scope, period, key, used: items.length, usedRefs }) + '\n',
        { encoding: 'utf8', flag: 'a' },
      ))
      .catch(() => {})
  }
  return result
}

async function replaceReportText(file, text) {
  const temp = file + '.revision.tmp'
  await writeFile(temp, text, 'utf8')
  await rename(temp, file)
}

async function namingProjects(cfg, scope, period, key) {
  const projects = new Map()
  const add = (sourceName, key = reportProjectKey(sourceName), path = '') => {
    if (!sourceName) return
    const existing = projects.get(key)
    if (existing) {
      if (!existing.path && path) existing.path = path
      return
    }
    const name = reportProjectName(cfg, key, sourceName)
    projects.set(key, { key, sourceName, name, path })
  }
  if (scope === 'project') {
    for (const item of cfg.projectReports) add(item.sourceName, reportProjectKey(item.sourceName), item.path)
  } else {
    if (!cfg.projectRoots[scope]) {
      for (const item of cfg.projects.filter(item => item.scope === scope)) add(item.name)
    }
    const root = cfg.outputs[0]
    if (root) {
      const entries = await readdir(join(root, scope, 'daily'), { withFileTypes: true }).catch(() => [])
      const existingDays = entries.filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
        .map(entry => entry.name).sort().reverse()
      const range = periodRange(period, key, scope)
      const scanStart = Number.isFinite(range.scanStart) ? range.scanStart : range.start
      const scanEnd = Number.isFinite(range.scanEnd) ? range.scanEnd : range.end
      const relevant = existingDays.filter(day => dayStart(day) >= scanStart && dayStart(day) < scanEnd)
      const days = [...new Set([...relevant, ...existingDays.slice(0, 30)])]
      const metadata = await Promise.all(days.map(day => readCurrentDailyMeta(root, scope, day)))
      for (const meta of metadata) {
        if (Array.isArray(meta?.projectSections)) {
          for (const item of meta.projectSections) {
            if (Array.isArray(item.sourceNames) && item.sourceNames.length) {
              item.sourceNames.forEach((name, idx) => add(name, item.keys?.[idx] || reportProjectKey(name)))
            } else {
              add(item.sourceName, item.key)
            }
          }
        } else {
          for (const sourceName of Object.keys(meta?.projects || {})) add(sourceName)
        }
      }
    }
  }
  return [...projects.values()].sort((left, right) => left.sourceName.localeCompare(right.sourceName, 'zh-CN'))
}

/** 汇总所有空间已识别项目（用于全局设置抽屉管理显示名与反查工作项目周报候选路径）。 */
async function allNamingProjects(cfg, period, key) {
  const projects = new Map()
  const add = (sourceName, itemKey, path, tag) => {
    if (!sourceName) return
    const k = itemKey || reportProjectKey(sourceName)
    const existing = projects.get(k)
    if (existing) {
      if (!existing.path && path) existing.path = path
      if (tag && !existing.scopes.includes(tag)) existing.scopes.push(tag)
      return
    }
    projects.set(k, {
      key: k,
      sourceName,
      name: reportProjectName(cfg, k, sourceName),
      path: path || '',
      scopes: tag ? [tag] : [],
    })
  }
  for (const item of cfg.projectReports) {
    add(item.sourceName, reportProjectKey(item.sourceName), item.path, 'project')
  }
  const [workList, studyList] = await Promise.all([
    namingProjects(cfg, 'work', period, key),
    namingProjects(cfg, 'study', period, key),
  ])
  for (const item of workList) add(item.sourceName, item.key, item.path, 'work')
  for (const item of studyList) add(item.sourceName, item.key, item.path, 'study')

  // 从工作扫描目录（自身及下层目录）反查已识别工作项目的真实文件夹路径，供项目周报一键添加。
  const workRoots = cfg.projectRoots.work || []
  if (workRoots.length) {
    const ignoreDirs = new Set(['node_modules', 'src', 'lib', 'test', 'tests', 'docs', 'dist', 'build', 'target', 'vendor', 'assets', 'public', 'scripts', 'config', 'coverage', 'venv', '__pycache__'])
    const resolvedDirs = new Map()
    const recordDir = (name, fullPath) => {
      if (!name) return
      const k = reportProjectKey(name)
      if (!resolvedDirs.has(k)) resolvedDirs.set(k, fullPath)
    }
    for (const rootPath of workRoots) {
      recordDir(projectNameOf(rootPath), rootPath)
      const level1 = await readdir(rootPath, { withFileTypes: true }).catch(() => [])
      for (const entry of level1) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || ignoreDirs.has(entry.name.toLowerCase())) continue
        const childPath = join(rootPath, entry.name)
        recordDir(entry.name, childPath)
        const level2 = await readdir(childPath, { withFileTypes: true }).catch(() => [])
        // 若子目录本身已是代码仓库，则不再往更深层查找，避免误匹配内部目录。
        if (level2.some(item => item.name === '.git' || item.name === 'package.json' || item.name === 'pyproject.toml')) continue
        for (const sub of level2) {
          if (!sub.isDirectory() || sub.name.startsWith('.') || ignoreDirs.has(sub.name.toLowerCase())) continue
          recordDir(sub.name, join(childPath, sub.name))
        }
      }
    }
    for (const project of projects.values()) {
      if (!project.path && project.scopes.includes('work') && resolvedDirs.has(project.key)) {
        project.path = resolvedDirs.get(project.key)
      }
    }
  }
  return [...projects.values()].sort((left, right) => left.sourceName.localeCompare(right.sourceName, 'zh-CN'))
}

function buildScheduleNextRuns(schedules) {
  const nextRuns = {}
  for (const scope of ['work', 'study']) {
    for (const period of PERIODS) {
      const task = schedules?.[scope]?.[period]
      nextRuns[scope + ':' + period] = task?.enabled ? nextCronAt(task.cron) : null
    }
  }
  return nextRuns
}

async function buildProjectReportsStatus(cfg, weekKey, isReadable) {
  return Promise.all(cfg.projectReports.map(async item => {
    const project = projectOf(item, cfg)
    const sched = projectScheduleOf(cfg, project)
    return {
      id: projectKeyOfName(project.sourceName),
      path: project.path,
      name: project.name,
      sourceName: project.sourceName,
      readable: await isReadable(project.path),
      hasReport: await projectReportExists(cfg, project, weekKey),
      storageName: project.storageName,
      schedule: { ...sched, nextRunAt: sched.enabled ? nextCronAt(sched.cron) : null },
    }
  }))
}

async function readCurrentDailyMeta(root, scope, day) {
  const dir = reportDir(root, scope, 'daily', day)
  const pointer = await loadJson(join(dir, 'current.json'), null)
  return pointer?.current
    ? readDraftMeta(dir, pointer.current, pointer)
    : loadJson(join(dir, 'meta.json'), null)
}

async function readStatus(rt, cfg, scope, period, key, file) {
  const range = periodRange(period, key, scope)
  const primary = cfg.outputs[0] || null
  const draft = await currentDraft(cfg, scope, period, key, file)
  const annotations = draft.name ? (await readAnnotations(cfg, scope, period, key, draft).catch(() => null))?.items : []
  const dir = draft.dir
  const drafts = draft.drafts
  const current = draft.name
  const text = draft.text
  const meta = draft.meta || null
  const nowKey = currentKey(period)
  const state = await loadJson(stateFile(), {})

  const checks = new Map()
  const isReadable = path => {
    if (!checks.has(path)) checks.set(path, isReadableDirectory(path))
    return checks.get(path)
  }
  const allRoots = [...new Set([...(cfg.projectRoots.work || []), ...(cfg.projectRoots.study || [])])]
  const [sources, outputs, unreadableProjectPaths, namedProjects, allNamed, projectReports] = await Promise.all([
    Promise.all(cfg.sources.map(async source => ({
      ...source,
      label: source.label || SOURCE_LABEL[source.kind] || '其它',
      readable: source.kind === 'dsh'
        ? typeof rt.ctx.sessionQuery?.listSessions === 'function'
        : source.kind === 'alma'
          ? Boolean(await resolveAlmaDatabase(source.path))
          : source.kind === 'opencode'
            ? Boolean(await resolveOpenCodeDatabase(source.path))
            : source.kind === 'antigravity'
              ? Boolean(await resolveAntigravityDatabase(source.path))
              : source.kind !== 'unknown' && await isReadable(source.path),
    }))),
    Promise.all(cfg.outputs.map(async path => ({
      path, scopePath: join(path, scope), primary: path === primary, readable: await isReadable(path),
    }))),
    Promise.all(allRoots.map(async path => await isReadable(path) ? null : path))
      .then(paths => paths.filter(Boolean)),
    namingProjects(cfg, scope, period, key),
    allNamingProjects(cfg, period, key),
    buildProjectReportsStatus(cfg, currentKey('weekly'), isReadable),
  ])

  return {
    ok: true,
    version: VERSION,
    scope,
    period,
    key,
    label: range.label,
    shortLabel: shortLabelOf(period, key, range),
    range: { start: range.start, end: range.end },
    isCurrent: key === nowKey,
    prevKey: shiftKey(period, key, -1),
    nextKey: shiftKey(period, key, 1),
    hasReport: drafts.length > 0,
    current,
    filePath: current && dir ? join(dir, current) : null,
    dir,
    text,
    sha: draft.sha,
    reportId: draft.reportId,
    annotations,
    meta,
    drafts,
    config: {
      sources,
      outputs,
      projects: cfg.projects,
      projectRoots: cfg.projectRoots,
      unreadableProjectPaths,
      projectReports,
      projectSchedules: cfg.projectSchedules,
      reportNames: cfg.reportNames,
      namingProjects: namedProjects,
      allNamingProjects: allNamed,
      schedules: cfg.schedules,
      scheduleNextRuns: buildScheduleNextRuns(cfg.schedules),
      schedule: {
        ...cfg.schedules[scope][period],
        scope,
        period,
        nextRunAt: nextCronAt(cfg.schedules[scope][period].cron),
        lastRunAt: state.tasks?.[scope + ':' + period]?.lastRunAt || (scope === 'work' && period === 'daily' ? state.lastRunAt : null) || null,
      },
    },
  }
}

/** 项目周报只读本周工作日报和项目目录，不扫描会话；返回结构与普通报告一致。 */
async function readProjectStatus(rt, cfg, projectPath, key, file) {
  const period = 'weekly'
  const range = periodRange(period, key, 'project')
  const project = resolveProjectTarget(cfg, projectPath)
  const draft = project
    ? await currentDraft(cfg, 'project', period, key, file, project)
    : { dir: null, drafts: [], name: null, text: null, sha: null, meta: null, reportId: null }
  const annotations = draft.name
    ? (await readAnnotations(cfg, 'project', period, key, draft, project).catch(() => null))?.items || []
    : []
  const nowKey = currentKey(period)
  const state = await loadJson(stateFile(), {})
  const checks = new Map()
  const isReadable = path => {
    if (!checks.has(path)) checks.set(path, isReadableDirectory(path))
    return checks.get(path)
  }
  const allRoots = [...new Set([...(cfg.projectRoots.work || []), ...(cfg.projectRoots.study || [])])]
  const [sources, outputs, unreadableProjectPaths, projectReports, namedProjects, allNamed] = await Promise.all([
    Promise.all(cfg.sources.map(async source => ({
      ...source,
      label: source.label || SOURCE_LABEL[source.kind] || '其它',
      readable: source.kind === 'dsh'
        ? typeof rt.ctx.sessionQuery?.listSessions === 'function'
        : source.kind === 'alma'
          ? Boolean(await resolveAlmaDatabase(source.path))
          : source.kind === 'opencode'
            ? Boolean(await resolveOpenCodeDatabase(source.path))
            : source.kind === 'antigravity'
              ? Boolean(await resolveAntigravityDatabase(source.path))
              : source.kind !== 'unknown' && await isReadable(source.path),
    }))),
    Promise.all(cfg.outputs.map(async path => ({
      path, scopePath: join(path, 'projects'), primary: path === cfg.outputs[0], readable: await isReadable(path),
    }))),
    Promise.all(allRoots.map(async path => await isReadable(path) ? null : path))
      .then(paths => paths.filter(Boolean)),
    buildProjectReportsStatus(cfg, key, isReadable),
    namingProjects(cfg, 'project', period, key),
    allNamingProjects(cfg, period, key),
  ])
  const schedule = project ? projectScheduleOf(cfg, project) : { enabled: false, cron: DEFAULT_CRONS.weekly }
  const taskId = project ? 'project:' + projectKeyOfName(project.sourceName) + ':weekly' : ''
  return {
    ok: true,
    version: VERSION,
    scope: 'project',
    period,
    key,
    project: project ? { path: project.path, name: project.name, sourceName: project.sourceName } : null,
    label: range.label,
    shortLabel: shortLabelOf(period, key, range),
    range: { start: range.start, end: range.end },
    isCurrent: key === nowKey,
    prevKey: shiftKey(period, key, -1),
    nextKey: shiftKey(period, key, 1),
    hasReport: draft.drafts.length > 0,
    current: draft.name,
    filePath: draft.name && draft.dir ? join(draft.dir, draft.name) : null,
    dir: draft.dir,
    text: draft.text,
    sha: draft.sha,
    reportId: draft.reportId,
    annotations,
    meta: draft.meta || null,
    drafts: draft.drafts,
    config: {
      sources,
      outputs,
      projects: cfg.projects,
      projectRoots: cfg.projectRoots,
      unreadableProjectPaths,
      projectReports,
      projectSchedules: cfg.projectSchedules,
      reportNames: cfg.reportNames,
      namingProjects: namedProjects,
      allNamingProjects: allNamed,
      schedules: cfg.schedules,
      scheduleNextRuns: buildScheduleNextRuns(cfg.schedules),
      schedule: {
        ...schedule,
        scope: 'project',
        period,
        project: project ? project.path : '',
        nextRunAt: schedule.enabled ? nextCronAt(schedule.cron) : null,
        lastRunAt: taskId ? state.tasks?.[taskId]?.lastRunAt || null : null,
      },
    },
  }
}

async function isReadableDirectory(path) {
  try {
    if (!(await stat(path)).isDirectory()) return false
    await access(path, constants.R_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/* -------------------------------- 生成 -------------------------------- */

/** 日报直接按项目排列，周月报保留本期内容与下期计划。 */
function reportHeadings(period) {
  const span = period === 'weekly' ? '周' : '月'
  return ['本' + span + '工作', '下' + span + '计划']
}

// 日报表达与事实规范：留底与复盘用，保留必要行动过程、排查细节和实际产出。
const DAILY_WRITING_RULES = [
  '',
  '表达与事实规范：',
  '1. 用自然完整的句子写清具体对象、行动、必要原因与已确认结果，不压成关键词片段。',
  '2. 同一项目内合并相关环节，代码推送、配置、拷贝等过程归入对应事项，不单独包装成项目成果。',
  '3. 文件只在便于查找关键产出时列出并说明用途，不罗列内部路径和函数名代替结果；必要缩写首次出现先解释。',
  '4. 不编造事实、数字、掌握程度或收益；讨论形成的方案写形成方案，代码修改写修改完成，明确通过的检查写检查通过；后续确认完成时更新为最新状态，不延续旧问题。',
  '5. 输入只是部分会话记录，缺少后续操作不代表没做、没弄懂或没验收；不评价用户，不输出建议、反思、待确认清单或数据缺口说明。',
  '6. 直接输出 Markdown 正文，不加思考过程、代码围栏、报告主标题或额外解释。',
].join('\n')

// 周报/月报/项目周报表达与事实规范：短句直给、具象交付、真实落点、去 AI 汇报腔。
const SUMMARY_WRITING_RULES = [
  '',
  '汇报表达与事实规范：',
  '1. 短句直给、平实白话：用自然大白话把「做了什么核心事 + 具象产出或结论 + 当前真实进度」讲清，每条 1–2 个短句（复杂事项最多 3 短句）。不要强造每条开头的四字抽象小标题（确需区分主题时只用简短实词），不写空泛拔高尾巴（如“为后续奠定基础”“显著提升效率”“便于后续核验”）。',
  '2. 留业务具象、去过程噪音：保留体现工作量与交付形态的具体信息（如几版汇总表、具体覆盖场景或案例、离线课件/HTML 样稿等）以及关键调研、对齐、交付的日期（如“12 月 3 日……”）；剔除单元测试/冒烟通过数、HTTP 状态码、文件权限、内存/流上限、代码行数增减、界面菜单点击路径等研发过程细节，以及随手清理临时文件、已作废试错等杂事。',
  '3. 写清真实进度落点：未完结或待落实的事项，在句尾自然交代当前状态（如“初稿已完成，正文仍在打磨”“对方同意交付，具体交接待落实”“某口径还需确认”），不把进行中硬写成已完成。仅含无实质进展的纯空转记录直接省略，不凑条数。',
  '4. 协作人名与系统名口径：保留真实协作同事姓名，以及作为业务对象、交付物或演示载体的产品/系统名（如 DSH、WorkBuddy 等）；仅隐藏个人写代码用的底层 AI 编码辅助工具名（如 Codex、Claude、Antigravity）和内部配置文件名（如 AGENTS.md）。',
  '5. 严守事实与计划边界：不编造事实、数字、成果或掌握程度；方案讨论写形成方案，代码修改写完成开发/修改，无运行验收记录不写已验证或已上线。后续计划只写记录中明确安排的动作，无依据只写“暂无明确计划。”。',
  '6. 干净输出：直接输出 Markdown 正文，不使用四级标题、表格或装饰符号，不重复主标题和表头，不输出思考过程、代码围栏、规则说明或数据缺口说明。',
].join('\n')

/** 各报告入口的任务目标与结构要求（与表达规范正交，不重复声明）。 */
function makeReportSystem(scope, period) {
  if (period === 'daily') return [
    '依据当天的' + (scope === 'study' ? '学习' : '工作') + '会话，按输入给出的项目分组整理日报。',
    '结构要求：直接按项目排列，不使用全篇的 ## 章节，也不新增未完成、疑问、卡点或建议板块；同一项目只出现一次，不从会话标题拆出新项目，不跨项目合并。',
    '每个项目固定格式：标题用“### 项目名：当天工作的简要总结”或对应编号“### P1：当天工作的简要总结”（不编号，摘要不另占一行）；紧跟一两句话交代项目用途或任务背景；再用 1. 2. 编号列出当天具体事项与必要详情；最后一段写“产出：……”说明最终交付物、功能、方案、结论或收获（无独立交付物时简明写当前推进阶段，不套用“均已启动”）。',
    '篇幅随项目数量和复杂度调整，不为固定字数压缩必要信息，也不凑条数。',
  ].join('\n')
  if (scope === 'work' && period === 'weekly') return [
    '依据本周工作日报，整理面向领导汇报的个人工作周报。',
    '结构要求：固定输出“## 本周工作与进展”和“## 下周计划”两章（不写中文序号，由程序统一编号），不新增问题与支持、个人研究或学习等额外章节，不设本周进展、成果或产出、当前状态等字段。',
    '第一章按输入给出的项目分组归并，每个项目标题写“### 项目名：一句话概括本周核心进展”或对应编号“### P1：一句话概括本周核心进展”（不编号），标题下不写“本部分围绕……”导语段，直接用 1. 2. 编号列出 2–4 条核心事项（最多 5 条，相关小改动合并）；禁止跨项目合并或新增分类，全周仅有无实质进展空壳记录的项目可直接省略。',
    '第二章按“### 项目名”（或“### P1”）分组，项目标题只写项目名，组内用 1. 2. 编号写明确安排的后续动作；无明确计划时写“暂无明确计划。”。',
  ].join('\n')
  if (period === 'monthly') return [
    '依据本月日报，整理面向领导或负责人汇报的精炼' + (scope === 'study' ? '学习' : '工作') + '月报。月报重点是把「这个月干了哪些核心事情、形成什么阶段性成果或结论」交代清楚，不是文字越多越好，不铺陈单日或单周的过程细节。',
    '结构要求：固定输出“## 本月工作”和“## 下月计划”两章，不新增其他章节。',
    '第一章按输入给出的项目分组归并，每个项目标题写“### 项目名：本月核心主线与成果”或对应编号“### P1：本月核心主线与成果”（不编号），标题下不写导语段，直接用 1. 2. 编号提炼 1–3 条（复杂核心项目最多 4 条）月度主线事项，合并跨周重复推进的动作；' + (scope === 'study' ? '按真实学习层级写清核心主题与理解或应用产出，不夸大为熟练掌握。' : '聚焦核心推进事项、关键交付物与阶段结论。') + '禁止跨项目合并或新增分类，全月仅有无实质进展空壳记录的项目可直接省略。',
    '第二章按“### 项目名”（或“### P1”）分组列出明确安排的下月动作；无明确计划时写“暂无明确计划。”。',
  ].join('\n')
  return [
    '依据本周学习日报，整理精炼的学习周报。',
    '结构要求：固定输出“## 本周工作”和“## 下周计划”两章，不新增其他章节。',
    '第一章按输入给出的项目分组归并，每个项目标题写“### 项目名：一句话概括本周主要收获”或对应编号“### P1：一句话概括本周主要收获”（不编号），标题下不写导语段，直接用 1. 2. 编号列出 2–4 条核心学习与实践事项（写清学了什么及实际形成的理解或产出，阅读、讨论和练习按真实层级表述，不夸大为熟练掌握）；禁止跨项目合并或新增分类，全周仅有无实质进展空壳记录的项目可直接省略。',
    '第二章按“### 项目名”（或“### P1”）分组列出明确安排的后续学习动作；无明确计划时写“暂无明确计划。”。',
  ].join('\n')
}

const DAILY_SYSTEM = makeReportSystem('work', 'daily')
const WEEKLY_SYSTEM = makeReportSystem('work', 'weekly')
const MONTHLY_SYSTEM = makeReportSystem('work', 'monthly')
const STUDY_DAILY_SYSTEM = makeReportSystem('study', 'daily')
const STUDY_WEEKLY_SYSTEM = makeReportSystem('study', 'weekly')
const STUDY_MONTHLY_SYSTEM = makeReportSystem('study', 'monthly')

// 项目周报固定两章：一、本周工作与进展；二、下周计划。
const PROJECT_WEEKLY_SYSTEM = [
  '依据本周工作日报中指定项目的内容，整理面向领导汇报的项目周报。只写输入中指定的这一个项目，其他项目的事项、产出、结论和计划全部略去。',
  '结构要求：固定输出“## 本周工作与进展”和“## 下周计划”两章（不写中文序号，由程序统一编号），不新增问题与支持、个人研究或学习等章节，不设成果或产出、当前状态等字段。',
  '第一章使用输入给出的项目名，标题写“### 项目名：一句话概括本周主要进展”（不编号，项目文件夹名仅用于定位日报，不混入项目名称），标题下不写导语段，直接用 1. 2. 编号列出 2–4 条核心事项（最多 5 条，相关小改动合并，按重要程度排列）。',
  '第二章直接用 1. 2. 编号列出该项目已明确安排的下周计划（不再重复项目三级标题）；无明确计划时写“暂无明确计划。”。',
].join('\n')

async function callModel(rt, system, user, maxTokens) {
  try {
    return await streamModel(rt, system, user, maxTokens, REPORT_REASONING_EFFORT)
  } catch (error) {
    const message = String((error && error.message) || '')
    // 换模型或换提供商后档位名可能不被支持；退回不指定档位再试一次。
    if (!REPORT_REASONING_EFFORT || !/effort|reasoning|unsupported/i.test(message)) throw error
    return streamModel(rt, system, user, maxTokens, undefined)
  }
}

async function streamModel(rt, system, user, maxTokens, reasoningEffort) {
  const ctx = rt.ctx
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (!llm || typeof llm.stream !== 'function') throw new Error('llm-unavailable')
  const selector = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
  const selection = selector && typeof selector.currentSelection === 'function' ? selector.currentSelection() : null
  const provider = String((selection && (selection.provider || selection.providerId)) || 'deepseek-account')
  const model = String((selection && (selection.model || selection.modelId)) || 'deepseek-flash')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  let text = ''
  let failure = null
  let finish = null
  let usage = null
  try {
    const chunks = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0.3,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      maxTokens,
      signal: controller.signal,
    })
    for await (const chunk of chunks) {
      if (!chunk) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'usage') usage = chunk.usage || null
      else if (chunk.type === 'finish') {
        finish = chunk.reason || null
        if (finish && finish.kind === 'error') failure = finish.failure || {}
      }
    }
  } finally {
    clearTimeout(timer)
  }
  if (failure) throw new Error(failure.message || 'llm-error')
  const trimmed = text.trim()
  if (!trimmed) {
    const reason = finish && finish.kind ? finish.kind : 'unknown'
    const error = new Error('llm-empty:' + reason)
    error.finish = finish
    error.usage = usage
    throw error
  }
  return { text: trimmed, provider, model, finish, usage }
}

/** 空回复或撞上输出上限时，放大预算再试；实在不行就用最后一次的文本。 */
async function callModelWithRetry(rt, system, user, maxTokens) {
  let budget = maxTokens
  let last = null
  let failure = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const out = await callModel(rt, system, user, budget)
      if (!out.finish || out.finish.kind !== 'max-tokens') return out
      last = out
      budget = Math.round(budget * 2)
    } catch (error) {
      const message = String((error && error.message) || '')
      if (!message.startsWith('llm-empty')) throw error
      last = null
      failure = error
      budget = Math.round(budget * 2)
    }
  }
  // 三次都是空回复时不能把 null 交给调用方，原样抛出最后一次的失败。
  if (last) return last
  throw failure || new Error('llm-empty')
}

/** 把一天的会话压成模型能读的摘要：去过程噪音，只留每轮「输入 → 输出」，按全天预算覆盖全部轮次。 */
function buildDailyDigest(sessions, range, meta) {
  const DAILY_DIGEST_BUDGET = 24000
  const trivialReq = /^(?:好|好的|可以|继续|继续吧|继续执行|开始|开始吧|行|嗯|恩|ok|okay|yes|go|go ahead|continue|proceed|确认|同意|明白|收到|下一步|请继续)[！!。.~～]*$/i
  const prepared = sessions.map((session) => {
    const turns = []
    for (const turn of session.turns) {
      if (!turn.requests.length) continue
      const req = String(turn.requests[0].text || '').replace(/\s+/g, ' ').trim()
      const res = turn.results.length > 0 ? String(turn.results[turn.results.length - 1].text || '').replace(/\s+/g, ' ').trim() : ''
      // 舍弃既无实质输入又无实质输出的空转确认轮；若“继续”触发了实质输出则保留。
      if (trivialReq.test(req) && res.length < 16) continue
      const files = productsOf([turn]).slice(0, 3).map((item) => baseName(item.path))
      const kind = turn.endKind === 'completed' ? '' : turn.endKind === null ? '〔未完成〕' : '〔' + turn.endKind + '〕'
      turns.push({ startedAt: turn.startedAt, req, res, files, kind })
    }
    return { session, turns }
  })
  const totalTurns = prepared.reduce((sum, item) => sum + item.turns.length, 0)
  const overhead = 200 + prepared.length * 60
  const perTurn = Math.floor(Math.max(120, (DAILY_DIGEST_BUDGET - overhead) / Math.max(1, totalTurns)))
  const reqCap = Math.max(48, Math.min(180, Math.floor(perTurn * 0.38)))
  const resCap = Math.max(80, Math.min(340, perTurn - reqCap - 24))
  // 极端多轮时按全段等间隔抽样并始终保留首尾，而不是从固定轮次截断。
  const maxTotalTurns = Math.max(60, Math.floor((DAILY_DIGEST_BUDGET - overhead) / (reqCap + resCap + 24)))
  const lines = []
  const totals = meta.stats || {}
  lines.push(`日期：${shortLabelOf('daily', dayOf(range.start), range).text}（${weekdayOf(range.start)}）`)
  lines.push(`会话 ${totals.sessions || 0} 个，有效轮次 ${totalTurns} 轮（原始 ${totals.turns || 0} 轮）`)
  for (const { session, turns } of prepared) {
    lines.push('')
    if (session.project) lines.push(`[项目] ${session.projectName || session.project}`)
    lines.push(`[任务] ${clip(session.title || session.id, 40)}（${SOURCE_LABEL[session.source] || session.source}，${turns.length} 轮）`)
    let selected = turns
    if (totalTurns > maxTotalTurns && turns.length > 4) {
      const quota = Math.max(4, Math.round(maxTotalTurns * (turns.length / totalTurns)))
      if (turns.length > quota) {
        const picked = []
        const last = turns.length - 1
        for (let i = 0; i < quota; i += 1) picked.push(turns[Math.round((i * last) / (quota - 1))])
        selected = picked
      }
    }
    for (const turn of selected) {
      const request = clip(turn.req, reqCap)
      const result = turn.res ? clipHeadTail(turn.res, resCap) : ''
      lines.push(`- ${clockOf(turn.startedAt)} ${turn.kind}${request}${result ? ' → ' + result : ''}${turn.files.length > 0 ? '〔产物 ' + turn.files.join('、') + '〕' : ''}`)
    }
    if (selected.length < turns.length) {
      lines.push(`- （本会话共 ${turns.length} 轮，已按全段等间隔保留 ${selected.length} 轮含首尾）`)
    }
  }
  return lines.join('\n')
}

/** 读一段时间内的日报，缺的记下来。工作/项目周报中前移纳入的上周末属于可选日，无日报不计缺失。 */
async function readDailyReports(cfg, scope, range) {
  const items = []
  const missing = []
  const scanStart = Number.isFinite(range.scanStart) ? range.scanStart : range.start
  const scanEnd = Number.isFinite(range.scanEnd) ? range.scanEnd : range.end
  const availableEnd = Math.min(scanEnd, dayStart(dayOf(Date.now())) + DAY)
  for (let at = scanStart; at < availableEnd; at += DAY) {
    const day = dayOf(at)
    const { text, meta } = await currentDraft(cfg, scope, 'daily', day)
    if (!text) {
      if (at >= range.start && at < range.end) missing.push(day)
      continue
    }
    items.push({ day, text, meta })
  }
  return { items, missing }
}

function stripDailyHeading(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^#\s/.test(line) && !/^>\s?/.test(line))
    .join('\n')
    .replace(/^\s+/, '')
}

/** 去掉模型外层包裹的 Markdown 代码围栏以及正文前复述的“周期：……”“说明：……”行。 */
function cleanModelText(text) {
  let body = String(text || '').trim()
  const fenced = /^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(body)
  if (fenced) body = fenced[1].trim()
  const lines = body.split(/\r?\n/)
  while (lines.length > 0 && (/^\s*$/.test(lines[0]) || /^(周期|日期|范围|说明)[:：]/.test(lines[0]))) lines.shift()
  return lines.join('\n').trim()
}

/** 统一章节、项目标题与列表；保持代码块内的原始内容。 */
function normalizeMarkdown(text) {
  const chapters = new Set(['本月工作', '本周工作', '本周工作与进展', '问题与需要的支持', '问题与支持', '需要的支持', '个人研究或学习', '个人学习', '个人研究', '产出与收获', '本周做了什么', '本月做了什么', '本周学了什么', '本月学了什么', '今天做了什么', '未完成事项', '问题与建议', '进行中', '问题与不足', '问题与阻塞', '本周重点', '本月重点', '进展与产出', '项目进展', '下周计划', '下周工作计划', '下月计划', '下月工作计划', '风险与待确认', '待确认与疑问', '今天学了什么', '理解与产出', '还没弄懂', '建议', '本周学习重点', '本月学习重点', '掌握情况', '待巩固'])
  const out = []
  const orders = new Map()
  let fence = null
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.replace(/\s+$/, '')
    const codeFence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (codeFence) {
      if (!fence) fence = codeFence[1]
      else if (codeFence[1][0] === fence[0] && codeFence[1].length >= fence.length) fence = null
      out.push(line)
      continue
    }
    if (fence) { out.push(raw); continue }
    const title = line.trim().replace(/^#{1,6}\s+/, '').replace(/^\*\*(.*?)\*\*$/, '$1')
      .replace(/^(?:第[一二三四五六七八九十百\d]+[章节部分]+\s*|[一二三四五六七八九十百]+[、.．]\s*|\d+(?:\.\d+)*[.．、)）]?\s+)/, '').replace(/[：:]$/, '').trim()
    if (chapters.has(title)) {
      line = '## ' + title
    } else if (/^#{2,6}\s+/.test(line.trim())) {
      line = '### ' + title
    } else if (/^#\s+/.test(line.trim())) {
      // 主标题由 headerOf 统一生成 不接收模型重复输出的报告标题
      continue
    } else if (/^\s*[-*+•·]\s+/.test(line)) {
      line = line.replace(/^(\s*)[-*+•·]\s+/, '$1- ')
    } else if (/^\s*\d+[.．、)）]\s*/.test(line)) {
      const previous = out.filter((item) => item.trim()).at(-1) || ''
      if (!/^\s*\d+\.\s/.test(previous)) orders.clear()
      line = line.replace(/^(\s*)\d+[.．、)）]\s*/, (_match, indent) => {
        const depth = indent.length
        for (const level of orders.keys()) if (level > depth) orders.delete(level)
        const order = (orders.get(depth) || 0) + 1
        orders.set(depth, order)
        return indent + order + '. '
      })
    }
    const heading = /^#{1,6}\s/.test(line)
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s/.test(line)
    const previous = out.length > 0 ? out[out.length - 1] : ''
    if (!line.trim() && !previous.trim()) continue
    if (heading && previous.trim() !== '') out.push('')
    else if (line.trim() && /^#{1,6}\s/.test(previous)) out.push('')
    else if (bullet && previous.trim() !== '' && !/^\s*(?:[-*+]|\d+[.)])\s/.test(previous)) out.push('')
    out.push(line)
  }
  return out.join('\n').trim()
}

/** 按二级章节拆分正文，代码块中的示例标题保持为原章节的内容。 */
function splitReportSections(text) {
  const sections = []
  let current = null
  let fence = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
      if (current) current.lines.push(line)
      continue
    }
    const heading = !fence && /^##\s+(.*)$/.exec(line)
    if (heading) {
      current = { title: heading[1].trim(), lines: [] }
      sections.push(current)
    } else if (current) current.lines.push(line)
  }
  return sections
}

/** 历史日报只提供实际行动与产出，旧评价、卡点和建议不再进入周月报输入。 */
function dailyContent(text) {
  const body = stripDailyHeading(text)
  const sections = splitReportSections(body)
  if (!sections.length) return body
  const accepted = new Set(['今天做了什么', '今天学了什么', '完成事项', '理解与产出', '产出与收获', '产物'])
  const prefix = body.slice(0, body.indexOf('\n## ' + sections[0].title) + 1)
  const projects = /^###\s/m.test(prefix) ? prefix.trim() : ''
  return [projects, ...sections.filter(section => accepted.has(section.title))
    .map(section => ['## ' + section.title, ...section.lines].join('\n').trim())].filter(Boolean).join('\n\n')
}

/** 日报去掉全篇栏目，同一项目的介绍、详情和产出合并保存。 */
function formatDailyProjects(text) {
  const body = dailyContent(normalizeMarkdown(text))
  const groups = new Map()
  let current = null
  let fence = null
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
      if (current) current.lines.push(line)
      continue
    }
    if (!fence && /^##\s/.test(line)) continue
    const heading = !fence && /^###\s+(.*)$/.exec(line)
    if (heading) {
      const title = heading[1].trim()
      const name = title.split(/[：:]/)[0].trim()
      if (!groups.has(name)) groups.set(name, { title, lines: [] })
      current = groups.get(name)
    } else if (current) current.lines.push(line)
  }
  const projects = [...groups.values()].filter(project => project.lines.some(line => line.trim()))
  if (!projects.length) throw new Error('report-outline-missing-content')
  return normalizeMarkdown(projects.map(project => '### ' + project.title + '\n\n' + project.lines.join('\n').trim()).join('\n\n'))
}

/** 生成出口按日报项目结构或周月报两章结构整理；缺少主内容时使用兜底。 */
function formatReportBody(text, scope, period) {
  if (period === 'daily') return formatDailyProjects(text)
  if (scope === 'work' && period === 'weekly') return formatWeeklyWork(text)
  const headings = reportHeadings(period)
  const sections = splitReportSections(normalizeMarkdown(text))
  const bodies = headings.map(title => sections.filter(section => section.title === title)
    .map(section => section.lines.join('\n').trim()).filter(Boolean).join('\n\n'))
  if (!bodies[0]) throw new Error('report-outline-missing-content')
  if (!bodies[1]) bodies[1] = '暂无明确计划。'
  return headings.map((title, index) => '## ' + title + '\n\n' + bodies[index]).join('\n\n')
}

/* ---------------------------- 个人工作周报 ---------------------------- */

function weeklySectionKind(title) {
  const value = String(title || '').replace(/^[一二三四五六七八九十百]+[、.．]\s*/, '').replace(/[：:]$/, '').trim()
  if (value === '本周工作与进展' || value === '本周工作') return 'work'
  if (value === '下周计划' || value === '下周工作计划') return 'plan'
  return ''
}

function monthlySectionKind(title) {
  const value = String(title || '').replace(/^[一二三四五六七八九十百]+[、.．]\s*/, '').replace(/[：:]$/, '').trim()
  if (value === '本月工作' || value === '本月工作与进展') return 'work'
  if (value === '下月计划' || value === '下月工作计划') return 'plan'
  return ''
}

function stripListMarker(line) {
  return String(line || '').replace(/^\s*[-*+•·]\s+/, '').replace(/^\s*\d+[.．、)）]\s+/, '').trim()
}

function parseWeeklyProject(title, lines) {
  const project = { title: title.replace(/^\d+[.．、)）]\s*/, '').trim(), lead: '', details: [] }
  let fence = null
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (fence) {
      project.details.push(line)
      if (new RegExp('^\\s*' + fence[0] + '{' + fence.length + ',}').test(line)) fence = null
      continue
    }
    const code = /^\s*(`{3,}|~{3,})/.exec(line)
    if (code) {
      fence = code[1]
      project.details.push(line)
      continue
    }
    if (!line.trim()) continue
    // 兼容上一版字段：只取冒号后的正文，状态这类派生信息不再保留。
    const field = /^\s*(?:[-*+•·]\s*)?(?:\*\*)?(本周进展|成果或产出|本周产出|产出|当前状态)(?:\*\*)?\s*[：:](?:\*\*)?\s*(.*)$/.exec(line)
    if (field) {
      if (field[1] !== '当前状态' && field[2].trim()) project.details.push(field[2].trim())
      continue
    }
    const detail = stripListMarker(line)
    if (!detail) continue
    if (/^\s*(?:[-*+•·]|\d+[.．、)）])\s+/.test(line)) project.details.push(detail)
    else if (!project.details.length) project.lead = project.lead ? project.lead + ' ' + detail : detail
    else project.details[project.details.length - 1] += ' ' + detail
  }
  return project
}

function parseWeeklyProjects(lines) {
  const projects = []
  let current = null
  let fence = null
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
      if (current) current.lines.push(line)
      continue
    }
    if (fence) {
      if (current) current.lines.push(raw)
      continue
    }
    const heading = /^###\s+(.*)$/.exec(line)
    if (heading) {
      current = { title: heading[1].trim(), lines: [] }
      projects.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  return projects.map(item => parseWeeklyProject(item.title, item.lines))
    .filter(project => project.title && (project.lead || project.details.length))
}

function weeklyProjectText(project) {
  const lines = ['### ' + project.title, '']
  const details = project.details.length ? project.details : [project.lead].filter(Boolean)
  details.forEach((detail, index) => lines.push((index + 1) + '. ' + detail))
  while (lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

function splitPlanLabel(text) {
  const value = String(text || '').trim()
  const bold = /^\*\*([^*]+?)[：:]\*\*\s*(.*)$/.exec(value)
  if (bold) return { project: bold[1].trim(), text: bold[2].trim() }
  const plain = /^([^：:\n]{1,24})[：:]\s*(.+)$/.exec(value)
  if (plain) return { project: plain[1].trim(), text: plain[2].trim() }
  return { project: '', text: value }
}

function parseWeeklyPlans(lines) {
  const groups = []
  let current = null
  let fence = null
  const loose = () => {
    let group = groups.find(item => item.project === '')
    if (!group) {
      group = { project: '', items: [] }
      groups.push(group)
    }
    return group
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (fence) {
      if (current && current.items.length) current.items[current.items.length - 1] += '\n' + line
      if (new RegExp('^\\s*' + fence[0] + '{' + fence.length + ',}').test(line)) fence = null
      continue
    }
    const code = /^\s*(`{3,}|~{3,})/.exec(line)
    if (code) {
      fence = code[1]
      if (current && current.items.length) current.items[current.items.length - 1] += '\n' + line
      continue
    }
    if (!line.trim()) continue
    const heading = /^###\s+(.*)$/.exec(line)
    if (heading) {
      // 计划的项目标题只保留项目名，冒号后的总结不带进下周计划。
      const project = heading[1].trim().replace(/^\d+[.．、)）]\s*/, '').split(/[：:]/)[0].trim()
      current = { project, items: [] }
      groups.push(current)
      continue
    }
    const bullet = /^\s*(?:\d+[.．、)）]|[-*+•·])\s+(.*)$/.exec(line)
    if (bullet) {
      const rawText = bullet[1].trim()
      const parsed = splitPlanLabel(rawText)
      if (current) {
        // 已经按 ### 分了项目时，条目里的“说明：”只是正文，不能再当成项目名。
        current.items.push(parsed.project === current.project ? parsed.text : rawText)
      } else if (parsed.project) {
        let group = groups.find(item => item.project === parsed.project)
        if (!group) {
          group = { project: parsed.project, items: [] }
          groups.push(group)
        }
        group.items.push(parsed.text)
      } else {
        loose().items.push(rawText)
      }
      continue
    }
    if (current) {
      if (current.items.length) current.items[current.items.length - 1] += ' ' + line.trim()
      else current.items.push(line.trim())
    } else {
      loose().items.push(line.trim())
    }
  }
  return groups.filter(group => (group.project || group.items.length) && !group.items.every(item => /^暂无明确计划[。.]?$/.test(item)))
}

function weeklyPlanText(groups) {
  const blocks = []
  for (const group of groups) {
    const items = group.items.filter(item => item && !/^暂无明确计划[。.]?$/.test(item))
    if (!items.length) continue
    const lines = []
    if (group.project) lines.push('### ' + group.project, '')
    items.forEach((item, index) => lines.push((index + 1) + '. ' + item))
    blocks.push(lines.join('\n'))
  }
  return blocks.length ? blocks.join('\n\n') : '暂无明确计划。'
}

/** 工作周报按个人周报模板重排：固定两章，项目标题不编号，计划按项目分组。 */
function formatWeeklyWork(text) {
  const sections = splitReportSections(normalizeMarkdown(text))
  const work = sections.find(section => weeklySectionKind(section.title) === 'work')
  if (!work) throw new Error('report-outline-missing-content')
  const projects = parseWeeklyProjects(work.lines)
  if (!projects.length) throw new Error('report-outline-missing-content')
  const plans = sections.find(section => weeklySectionKind(section.title) === 'plan')
  const planText = plans ? weeklyPlanText(parseWeeklyPlans(plans.lines)) : '暂无明确计划。'
  return [
    '## 一、本周工作与进展\n\n' + projects.map(project => weeklyProjectText(project)).join('\n\n'),
    '## 二、下周计划\n\n' + planText,
  ].join('\n\n')
}

/* ------------------------------ 项目周报 ------------------------------ */

/** 按 Markdown 项目标题拆分段落，忽略代码块中的标题。 */
function reportProjectBlocks(text) {
  const blocks = []
  let current = null
  let fence = null
  const flush = () => {
    if (current) blocks.push(current)
    current = null
  }
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      if (current) current.lines.push(raw)
      if (!fence) fence = marker[1]
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
      continue
    }
    if (fence) {
      if (current) current.lines.push(raw)
      continue
    }
    const heading = /^###\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      const title = heading[1].trim()
      current = { title, lines: [] }
      continue
    }
    if (/^#{1,2}\s/.test(line)) {
      flush()
      continue
    }
    if (current) current.lines.push(raw)
  }
  flush()
  return blocks.filter(block => block.lines.some(line => line.trim()))
}

function projectBlockHash(block) {
  return sha256(block.lines.join('\n').trim())
}

function dailyProjectSections(item) {
  const blocks = reportProjectBlocks(dailyContent(item.text))
  const saved = item.meta?.projectSections
  if (Array.isArray(saved)) {
    const used = new Set()
    const sections = []
    for (const block of blocks) {
      const available = saved.filter(row => !used.has(row))
      const titled = available.filter(row => row.title === block.title)
      const hash = projectBlockHash(block)
      const matchingBody = available.filter(row => row.bodyHash === hash)
      const match = titled.find(row => row.bodyHash === hash)
        || (titled.length === 1 ? titled[0] : matchingBody.length === 1 ? matchingBody[0] : null)
      if (!match) continue
      used.add(match)
      const keys = Array.isArray(match.keys) && match.keys.length ? match.keys : [match.key]
      const sourceNames = Array.isArray(match.sourceNames) && match.sourceNames.length ? match.sourceNames : [match.sourceName]
      sections.push({ ...block, key: match.key, keys, sourceName: match.sourceName, sourceNames, displayName: match.displayName || '' })
    }
    return sections
  }
  const known = new Map(Object.keys(item.meta?.projects || {}).map(name => [reportProjectKey(name), name]))
  const titles = blocks.map(block => block.title.split(/[：:]/)[0].trim())
  const used = new Set(titles.map(reportProjectKey))
  const unmatched = titles.filter(name => !known.has(reportProjectKey(name)))
  const remaining = [...known].filter(([key]) => !used.has(key))
  return blocks.flatMap((block, index) => {
    const heading = titles[index]
    const key = reportProjectKey(heading)
    if (!known.size || known.has(key)) {
      const sourceName = known.get(key) || heading
      return [{ ...block, key, keys: [key], sourceName, sourceNames: [sourceName], displayName: '' }]
    }
    if (unmatched.length === 1 && remaining.length === 1) {
      const [[k, sourceName]] = remaining
      return [{ ...block, key: k, keys: [k], sourceName, sourceNames: [sourceName], displayName: '' }]
    }
    return []
  })
}

function resolveSectionDisplayName(block, cfg) {
  const keys = Array.isArray(block.keys) && block.keys.length ? block.keys : [block.key]
  const sourceNames = Array.isArray(block.sourceNames) && block.sourceNames.length ? block.sourceNames : [block.sourceName]
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]
    if (Object.hasOwn(cfg?.reportNames || {}, k) && cfg.reportNames[k]) return cfg.reportNames[k]
  }
  return reportProjectName(cfg, keys[0], sourceNames[0])
}

function groupDailyProjects(items, cfg) {
  const projects = new Map()
  for (const item of items) for (const block of dailyProjectSections(item)) {
    const displayName = resolveSectionDisplayName(block, cfg)
    const groupKey = 'name:' + projectKeyOfName(displayName)
    if (!projects.has(groupKey)) {
      projects.set(groupKey, {
        key: block.key,
        keys: new Set(),
        sourceName: block.sourceName,
        sourceNames: new Set(),
        name: displayName,
        blocks: [],
        sessions: 0,
        countedDays: new Set(),
      })
    }
    const project = projects.get(groupKey)
    for (const k of block.keys || [block.key]) project.keys.add(k)
    for (const sn of block.sourceNames || [block.sourceName]) {
      project.sourceNames.add(sn)
      const countKey = item.day + ':' + sn
      if (!project.countedDays.has(countKey)) {
        project.countedDays.add(countKey)
        project.sessions += Number(item.meta?.projects?.[sn] || 0)
      }
    }
    project.blocks.push({ ...block, day: item.day })
  }
  return [...projects.values()].map((project, index) => ({
    key: project.key,
    keys: [...project.keys],
    sourceName: project.sourceName,
    sourceNames: [...project.sourceNames],
    blocks: project.blocks,
    sessions: project.sessions,
    token: 'P' + (index + 1),
    name: project.name,
  }))
}

function cleanProjectHeadingLabel(raw) {
  return String(raw || '').split(/[：:]/)[0].replace(/[「」『』《》"'“”]/g, '').trim()
}

function projectMatchesLabel(project, rawLabel) {
  const label = cleanProjectHeadingLabel(rawLabel)
  if (!label) return false
  const token = String(project.token || '').trim()
  if (token) {
    if (label === token) return true
    const stripped = label.replace(/^[【\[\(（]\s*/, '').replace(/\s*[】\]\)）].*$/, '').trim()
    if (stripped === token) return true
    if (new RegExp('^' + token + '(?:[\\s.、)）(（【\\[]|$)').test(label)) return true
  }
  const normalized = projectKeyOfName(label.replace(/^[【\[]\s*P\d+\s*[】\]]\s*/i, '').replace(/^P\d+[\s.、]+/i, '').trim())
  if (!normalized) return false
  if (project.name && normalized === projectKeyOfName(project.name)) return true
  const sources = Array.isArray(project.sourceNames) && project.sourceNames.length
    ? project.sourceNames
    : (project.sourceName ? [project.sourceName] : [])
  return sources.some(name => normalized === projectKeyOfName(name))
}

function matchProjectBlock(blocks, project) {
  const exactToken = blocks.find(block => cleanProjectHeadingLabel(block.title) === project.token)
  if (exactToken) return exactToken
  return blocks.find(block => projectMatchesLabel(project, block.title)) || null
}

/** 仅含“未完成/已启动/整理阶段、无实质交付物”的空壳项目，允许模型在周报中省略。 */
function isHollowDailyProject(project) {
  const rawLines = (project.blocks || [])
    .flatMap(block => block.lines || [])
    .map(line => String(line || '').trim())
    .filter(line => line && !/^产出[：:]\s*$/.test(line))
  if (!rawLines.length) return true
  const coreLines = rawLines
    .filter(line => /^\s*(?:[-*+•·]|\d+[.．、)）])\s+/.test(line) || /^(?:产出|交付物|收获)[：:]/.test(line))
    .map(line => stripListMarker(line))
    .filter(Boolean)
  const check = coreLines.length ? coreLines : rawLines.map(line => stripListMarker(line)).filter(Boolean)
  if (!check.length) return true
  const hollow = /(未完成|未形成可确认的交付物|未记录后续处理结果|未记录具体改动|均已启动|已启动|处于.{0,12}(?:整理|梳理|排版)阶段|开展.{0,24}(?:梳理|整理)[。.]?$)/
  return check.every(line => hollow.test(line))
}

function projectBlockText(block, name) {
  const summary = block.title.split(/[：:]/).slice(1).join('：').trim()
  return '### ' + name + (summary ? '：' + summary : '') + '\n\n' + block.lines.join('\n').trim()
}

/** 模型没给出可用结构时，按日报原样整理，保留固定两章。 */
function projectFallbackWeekly(name, blocks, span = '本周', headings = ['一、本周工作与进展', '二、下周计划']) {
  const details = []
  const plain = []
  for (const block of blocks) for (const raw of block.lines) {
    const line = raw.trim()
    if (!line) continue
    if (/^\s*(?:[-*+•·]|\d+[.．、)）])\s+/.test(raw)) {
      const value = stripListMarker(raw)
      if (value) details.push(value)
    } else if (/^(?:产出|交付物|收获)[：:]/.test(line)) {
      details.push(line)
    } else if (!/^产出[：:]\s*$/.test(line)) {
      plain.push(line)
    }
  }
  const unique = [...new Set(details)].slice(0, 8)
  if (!unique.length) unique.push(clip(plain.join(' '), 300) || span + '日报中有该项目的记录，但缺少可整理的具体事项。')
  return [
    '## ' + headings[0],
    '',
    '### ' + name + '：' + span + '记录',
    '',
    ...unique.map((item, index) => (index + 1) + '. ' + item),
    '',
    '## ' + headings[1],
    '',
    '暂无明确计划。',
  ].join('\n')
}

/** 项目周报固定两章：一、本周工作与进展（只取目标项目）；二、下周计划（无有效计划时写“暂无明确计划。”）。 */
function formatProjectWeekly(text, name, sourceName = '') {
  const sections = splitReportSections(normalizeMarkdown(text))
  const work = sections.find(section => weeklySectionKind(section.title) === 'work')
  if (!work) throw new Error('report-outline-missing-content')
  const projects = parseWeeklyProjects(work.lines)
  if (!projects.length) throw new Error('report-outline-missing-content')
  const target = projectKeyOfName(name)
  const sourceTarget = sourceName ? projectKeyOfName(sourceName) : ''
  const titleName = project => projectKeyOfName(project.title.split(/[：:]/)[0].replace(/[「」『』《》【】\[\]"'“”]/g, ''))
  // 模型若擅自换项目名，宁可退回日报兜底，也不能把其他项目的内容挂到当前项目上。
  const chosen = projects.find(project => titleName(project) === target)
    || (sourceTarget ? projects.find(project => titleName(project) === sourceTarget) : null)
    || (projects.length === 1 && (titleName(projects[0]).includes(target) || (sourceTarget && titleName(projects[0]).includes(sourceTarget))) ? projects[0] : null)
  if (!chosen) throw new Error('report-outline-project-mismatch')
  const summary = chosen.title.split(/[：:]/).slice(1).join('：').trim()
  const details = chosen.details.slice()
  if (!details.length && chosen.lead) details.push(chosen.lead)
  if (!details.length) throw new Error('report-outline-missing-content')
  const title = name + (summary ? '：' + summary : '')

  const planSection = sections.find(section => weeklySectionKind(section.title) === 'plan')
  const planItems = []
  if (planSection) {
    let activeProject = ''
    for (const raw of planSection.lines) {
      const line = raw.trim()
      if (!line) continue
      const heading = /^###\s+(.*)$/.exec(line)
      if (heading) {
        activeProject = projectKeyOfName(heading[1].trim().replace(/^\d+[.．、)）]\s*/, '').split(/[：:]/)[0].replace(/[「」『』《》【】\[\]"'“”]/g, ''))
        continue
      }
      if (activeProject && activeProject !== target && !activeProject.includes(target) && (!sourceTarget || activeProject !== sourceTarget)) continue
      const item = stripListMarker(line)
      if (!item || /^暂无明确计划[。.]?$/.test(item)) continue
      planItems.push(item)
    }
  }
  const planBody = planItems.length
    ? planItems.map((item, index) => (index + 1) + '. ' + item).join('\n')
    : '暂无明确计划。'

  return [
    '## 一、本周工作与进展',
    '',
    '### ' + title,
    '',
    ...details.map((item, index) => (index + 1) + '. ' + item),
    '',
    '## 二、下周计划',
    '',
    planBody,
  ].join('\n')
}

function buildProjectInput(project, blocks, missing, absent, cap, range) {
  const lines = ['项目：' + project.name, '周期：' + weeklyPeriodText(range)]
  if (project.sourceName !== project.name) lines.push('项目文件夹名：' + project.sourceName)
  lines.push('已读取日报 ' + blocks.length + ' 天：' + blocks.map(item => item.day.slice(5)).join('、'))
  if (missing.length) lines.push('缺日报 ' + missing.length + ' 天：' + missing.map(day => day.slice(5)).join('、'))
  if (absent.length) lines.push('有日报但没有该项目 ' + absent.length + ' 天：' + absent.map(day => day.slice(5)).join('、'))
  const perDayBudget = Math.max(800, Math.floor(cap / Math.max(1, blocks.length)))
  for (const item of blocks) {
    lines.push('', '=== ' + item.day + ' ' + weekdayOf(dayStart(item.day)) + ' ===')
    lines.push('### ' + project.name)
    lines.push(summarizeDailySections(String(item.lines.join('\n')).trim(), perDayBudget))
  }
  return lines.join('\n')
}

function projectHeaderOf(project, range, meta) {
  const lines = ['# 项目周报', '']
  lines.push('**项目：** ' + project.name + '  ')
  lines.push('**周报周期：** ' + weeklyPeriodText(range) + '  ')
  lines.push('**提交时间：** ' + clockStamp(Date.parse(meta.generatedAt) || Date.now()) + '  ')
  return lines.join('\n') + '\n\n'
}

/** 把当前稿批注压成给模型的修改意见；去掉用户占位用的 xxxx。 */
function annotationInput(items, docIdMap = null) {
  const lines = []
  for (const item of Array.isArray(items) ? items : []) {
    const note = String((item && item.note) || '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*x{3,}\s*$/i.test(line))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!note) continue
    const quote = String((item && item.quote) || '').replace(/\s+/g, ' ').trim()
    lines.push(quote ? `- 原句：${quote}` : '- 针对：整篇')
    lines.push(`  意见：${note}`)
    const refIds = docIdMap && item && item.id ? docIdMap.get(item.id) : null
    if (refIds && refIds.length) lines.push(`  关联参考文档：${refIds.join('、')}`)
  }
  return lines.join('\n')
}

/** 按各项目内容体量与活跃天数加权分配输入预算（水桶式分配），避免零碎项目挤压核心项目。 */
function allocateProjectBudgets(entries, totalBudget, minPerProject, maxPerProject) {
  const budgets = entries.map(() => 0)
  if (!entries.length) return budgets
  const caps = entries.map(item => Math.min(maxPerProject, Math.max(1, item.rawLength)))
  const totalNeed = caps.reduce((sum, value) => sum + value, 0)
  if (totalNeed <= totalBudget) return caps

  const floors = caps.map(cap => Math.min(cap, minPerProject))
  let remaining = totalBudget - floors.reduce((sum, value) => sum + value, 0)
  if (remaining <= 0) {
    const even = Math.max(200, Math.floor(totalBudget / entries.length))
    return caps.map(cap => Math.min(cap, even))
  }
  for (let i = 0; i < entries.length; i += 1) budgets[i] = floors[i]
  const active = new Set(entries.map((_, index) => index).filter(index => budgets[index] < caps[index]))
  while (remaining > 0 && active.size > 0) {
    let weightSum = 0
    for (const index of active) weightSum += Math.max(1, entries[index].weight)
    let distributed = 0
    const saturated = []
    for (const index of active) {
      const room = caps[index] - budgets[index]
      const share = Math.max(1, Math.floor((remaining * Math.max(1, entries[index].weight)) / weightSum))
      const grant = Math.min(room, remaining - distributed, share)
      budgets[index] += grant
      distributed += grant
      if (budgets[index] >= caps[index]) saturated.push(index)
      if (distributed >= remaining) break
    }
    for (const index of saturated) active.delete(index)
    if (distributed <= 0) break
    remaining -= distributed
  }
  return budgets
}

function summarizeDailySections(text, cap) {
  const body = dailyContent(text).replace(/\n{2,}/g, '\n').trim()
  if (body.length <= cap) return body
  const notice = '［摘要已省略超出预算的记录，不据此推断事项状态。］'
  const units = []
  let fence = null
  let code = []
  let section = null
  let project = null
  for (const line of body.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      code.push(line)
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length) {
        units.push({ text: code.join('\n'), priority: 2, atomic: true, parents: [section, project].filter(value => value !== null) })
        fence = null
        code = []
      }
      continue
    }
    if (mark) { fence = mark[1]; code = [line]; continue }
    if (!line.trim()) continue
    const heading = /^#{2,3}\s/.test(line)
    const outcome = /^(?:\d+[.、]\s*|[-*]\s*)?(?:产出|收获|交付物)[：:]/.test(line.trim())
    if (/^##\s/.test(line)) { section = units.length; project = null }
    else if (/^###\s/.test(line)) project = units.length
    units.push({ text: line, priority: heading ? 0 : outcome ? 1 : 2, atomic: heading,
      parents: [section, project].filter(value => value !== null && value !== units.length) })
  }
  // 未闭合代码块不进入摘要，避免把其后的正文误当作代码。
  const chosen = new Map()
  let available = Math.max(0, cap - notice.length - 1)
  for (const priority of [0, 1, 2]) {
    const candidates = units.map((unit, index) => ({ ...unit, index })).filter(unit => unit.priority === priority)
    for (let index = 0; index < candidates.length; index++) {
      const unit = candidates[index]
      if (unit.parents.some(parent => !chosen.has(parent))) continue
      const budget = Math.min(available, Math.max(0, Math.floor(available / (candidates.length - index))))
      let value = unit.text
      if (value.length + 1 > budget) {
        if (unit.atomic) continue
        // 只选完整句子；无句末标点的超长记录整条略过，不制造半句话。
        const sentences = value.match(/[^。！？]+[。！？](?:[”’」』])?/g) || []
        value = ''
        for (const sentence of sentences) {
          if (value.length + sentence.length + 1 > budget) break
          value += sentence
        }
      }
      if (!value) continue
      chosen.set(unit.index, value)
      available -= value.length + 1
    }
  }
  // 按原顺序还原标题和内容；优先选择产出，不把产出挪到项目标题之前。
  return [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value).concat(notice).join('\n')
}

function aggregateDailies(dailies) {
  const stats = { sessions: 0, turns: 0, completed: 0, aborted: 0, errored: 0, running: 0, toolCalls: 0, errors: 0 }
  const counts = { dsh: 0, codex: 0, claude: 0, alma: 0, opencode: 0, antigravity: 0, workbuddy: 0 }
  for (const item of dailies) {
    const own = item.meta && item.meta.stats
    if (own) for (const name of Object.keys(stats)) stats[name] += Number(own[name] || 0)
    const ownCounts = item.meta && item.meta.counts
    if (ownCounts) for (const name of Object.keys(counts)) counts[name] += Number(ownCounts[name] || 0)
  }
  return { stats, counts }
}

/** 中文日期，供个人周报表头使用；数字留空格，和模板写法一致。 */
function cnDateText(ms) {
  const at = new Date(ms + 8 * 3600 * 1000)
  return at.getUTCFullYear() + ' 年 ' + (at.getUTCMonth() + 1) + ' 月 ' + at.getUTCDate() + ' 日'
}

/** 模板表头：2026 年 11 月 23 日—11 月 27 日；跨年时补出年份。 */
function weeklyPeriodText(range) {
  const from = new Date(range.start + 8 * 3600 * 1000)
  const to = new Date(range.end - 86400000 + 8 * 3600 * 1000)
  const head = from.getUTCFullYear() + ' 年 ' + (from.getUTCMonth() + 1) + ' 月 ' + from.getUTCDate() + ' 日'
  const tail = (from.getUTCFullYear() === to.getUTCFullYear() ? '' : to.getUTCFullYear() + ' 年 ')
    + (to.getUTCMonth() + 1) + ' 月 ' + to.getUTCDate() + ' 日'
  return head + '—' + tail
}

function clockStamp(ms) {
  const at = new Date(ms + 8 * 3600 * 1000)
  const pad = (value) => String(value).padStart(2, '0')
  return cnDateText(ms) + ' ' + pad(at.getUTCHours()) + ':' + pad(at.getUTCMinutes())
}

function headerOf(scope, period, key, range, meta) {
  if (scope === 'work' && period === 'weekly') {
    // 个人周报表头固定三行：姓名、周期、提交时间；数据缺口只留在元数据和面板提示。
    const lines = ['# 个人周报', '']
    const author = String(meta.author || '').trim()
    if (author) lines.push('**姓名：** ' + author + '  ')
    lines.push('**周报周期：** ' + weeklyPeriodText(range) + '  ')
    lines.push('**提交时间：** ' + clockStamp(Date.parse(meta.generatedAt) || Date.now()) + '  ')
    return lines.join('\n') + '\n\n'
  }
  const kind = scope === 'study' ? '学习' : '工作'
  const title = period === 'daily'
    ? shortLabelOf('daily', key, range).text + ' ' + weekdayOf(range.start) + ' ' + kind + '日报'
    : shortLabelOf(period, key, range).text + ' ' + kind + (period === 'weekly' ? '周报' : '月报')
  return `# ${title}\n\n`
}

function emptyDailySections() {
  return '本期没有可整理的项目记录。\n'
}

async function composeDaily(rt, scope, key, range, sessions, meta, cfg) {
  if (sessions.length === 0) {
    // 项目内没会话就不必花一次模型调用，直接写一份"今天没有"的稿子。
    meta.model = { skipped: true, reason: 'no-session' }
    meta.projectSections = []
    return headerOf(scope, 'daily', key, range, meta) + emptyDailySections() + '\n'
  }
  // 按最终报告名称合并同映射名项目，避免不同目录映射为同一名称时日报出现重复子项。
  const groups = new Map()
  const tagged = sessions.map(session => {
    const sourceName = session.projectName || session.project
    const sourceKey = reportProjectKey(sourceName)
    const displayName = reportProjectName(cfg, sourceKey, sourceName)
    const groupKey = 'name:' + projectKeyOfName(displayName)
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        key: sourceKey,
        keys: new Set([sourceKey]),
        sourceName,
        sourceNames: new Set([sourceName]),
        token: 'P' + (groups.size + 1),
        name: displayName,
      })
    } else {
      const existing = groups.get(groupKey)
      existing.keys.add(sourceKey)
      existing.sourceNames.add(sourceName)
    }
    const { token } = groups.get(groupKey)
    return { ...session, project: token, projectName: token, projectKey: token }
  })
  const projects = [...groups.values()].map(project => ({
    ...project,
    keys: [...project.keys],
    sourceNames: [...project.sourceNames],
  }))
  const digest = projects.map(project => `${project.token} = ${project.name}`).join('\n') + '\n\n' + buildDailyDigest(tagged, range, meta)
  const system = (scope === 'study' ? STUDY_DAILY_SYSTEM : DAILY_SYSTEM) + DAILY_WRITING_RULES
  meta.promptHash = sha256(system).slice(0, 8)
  let blocks = []
  try {
    const out = await callModelWithRetry(rt, system, digest, 3200)
    blocks = reportProjectBlocks(formatDailyProjects(cleanModelText(out.text)))
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
  } catch (error) {
    meta.model = { fallback: true, error: String((error && error.message) || error).slice(0, 160) }
  }
  const fallback = reportProjectBlocks(renderDaily('daily', key, tagged, meta, scope))
  const body = projects.map(project => {
    const summarized = matchProjectBlock(blocks, project)
    if (!summarized) meta.model.fallback = true
    return projectBlockText(summarized || matchProjectBlock(fallback, project), project.name)
  })
  meta.projectSections = projects.map((project, index) => {
    const block = reportProjectBlocks(body[index])[0]
    return {
      key: project.key,
      keys: project.keys,
      sourceName: project.sourceName,
      sourceNames: project.sourceNames,
      displayName: project.name,
      title: block.title,
      bodyHash: projectBlockHash(block),
    }
  })
  return headerOf(scope, 'daily', key, range, meta) + body.join('\n\n') + '\n'
}

async function composeSpan(rt, cfg, scope, period, key, range, meta) {
  const { items, missing } = await readDailyReports(cfg, scope, range)
  meta.dailies = { used: items.map((item) => item.day), missing }
  if (items.length === 0) return { error: 'no-daily' }

  const totals = aggregateDailies(items)
  meta.stats = totals.stats
  meta.counts = totals.counts
  const incompleteDays = items.filter(item => item.meta?.sourceErrors?.length || item.meta?.unreadable?.length).map(item => item.day)
  if (incompleteDays.length) {
    meta.sourceErrors = [{ source: 'daily', message: '以下日报有会话读取错误：' + incompleteDays.map(day => day.slice(5)).join('、') }]
  }
  if (period === 'weekly') return composeWeekly(rt, cfg, scope, key, range, meta, items, missing)
  return composeMonthly(rt, cfg, scope, key, range, meta, items, missing)
}

async function composeMonthly(rt, cfg, scope, key, range, meta, items, missing) {
  const projects = groupDailyProjects(items, cfg)
  const headings = reportHeadings('monthly')
  const render = (body, plan) => ({ text: headerOf(scope, 'monthly', key, range, meta)
    + `## ${headings[0]}\n\n${body}\n\n## ${headings[1]}\n\n${plan}\n` })
  if (!projects.length) {
    meta.model = { skipped: true, reason: 'no-project-records' }
    return render('本月日报中没有可整理的项目记录。', '暂无明确计划。')
  }
  const prepared = projects.map(project => {
    const days = new Set(project.blocks.map(block => block.day)).size
    const body = project.blocks.map(block => `### ${block.day}\n${block.lines.join('\n').trim()}`).join('\n\n')
    return { project, days, body, rawLength: body.length, weight: Math.max(1, body.length) * (1 + 0.15 * Math.min(days, 20)) }
  })
  const budgets = allocateProjectBudgets(prepared, 28000, 400, 8000)
  const input = [
    `周期：${shortLabelOf('monthly', key, range).text}`,
    `已读取日报 ${items.length} 天，缺日报 ${missing.length} 天`,
    ...prepared.map((entry, index) => {
      const counts = `${entry.days} 天有记录` + (entry.project.sessions ? `，${entry.project.sessions} 个会话` : '')
      return `【${entry.project.token}】${entry.project.name}（${counts}）\n${summarizeDailySections(entry.body, budgets[index])}`
    }),
  ].join('\n\n')
  const system = (scope === 'study' ? STUDY_MONTHLY_SYSTEM : MONTHLY_SYSTEM) + SUMMARY_WRITING_RULES
  meta.promptHash = sha256(system).slice(0, 8)
  let blocks = []
  let plan = '暂无明确计划。'
  let modelSucceeded = false
  try {
    const out = await callModelWithRetry(rt, system, input, 5600)
    const sections = splitReportSections(normalizeMarkdown(cleanModelText(out.text)))
    const work = sections.find(section => monthlySectionKind(section.title) === 'work')
    blocks = work ? parseWeeklyProjects(work.lines).map(project => ({
      title: project.title,
      lines: (project.details.length ? project.details : [project.lead].filter(Boolean)).map((line, index) => `${index + 1}. ${line}`),
    })).filter(block => block.lines.length) : []
    const plans = sections.find(section => monthlySectionKind(section.title) === 'plan')
    if (plans) {
      plan = weeklyPlanText(parseWeeklyPlans(plans.lines).flatMap(group => {
        if (!group.project) return [group]
        const matched = projects.find(project => projectMatchesLabel(project, group.project))
        return matched ? [{ ...group, project: matched.name }] : []
      }))
    }
    modelSucceeded = true
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
  } catch (error) {
    const message = String((error && error.message) || error)
    const finish = error && error.finish ? ' finish=' + JSON.stringify(error.finish).slice(0, 160) : ''
    meta.model = { fallback: true, error: (message + finish).slice(0, 240) }
  }
  const matchedAny = modelSucceeded && projects.some(project => Boolean(matchProjectBlock(blocks, project)))
  const body = []
  for (const project of projects) {
    const block = matchProjectBlock(blocks, project)
    if (block) {
      body.push(projectBlockText(block, project.name))
      continue
    }
    if (matchedAny && isHollowDailyProject(project)) continue
    meta.model.fallback = true
    body.push(reportProjectBlocks(projectFallbackWeekly(project.token, project.blocks, '本月', headings))
      .map(item => projectBlockText(item, project.name)).join('\n\n'))
  }
  return render(body.join('\n\n'), plan)
}

async function composeWeekly(rt, cfg, scope, key, range, meta, items, missing) {
  const projects = groupDailyProjects(items, cfg)
  const headings = scope === 'work' ? ['一、本周工作与进展', '二、下周计划'] : reportHeadings('weekly')
  const render = (body, plan) => ({ text: headerOf(scope, 'weekly', key, range, meta)
    + `## ${headings[0]}\n\n${body}\n\n## ${headings[1]}\n\n${plan}\n` })
  if (!projects.length) {
    meta.model = { skipped: true, reason: 'no-project-records' }
    return render('本周日报中没有可整理的项目记录。', '暂无明确计划。')
  }
  const prepared = projects.map(project => {
    const days = new Set(project.blocks.map(block => block.day)).size
    const body = project.blocks.map(block => `### ${block.day}\n${block.lines.join('\n').trim()}`).join('\n\n')
    return { project, days, body, rawLength: body.length, weight: Math.max(1, body.length) * (1 + 0.15 * Math.min(days, 7)) }
  })
  const budgets = allocateProjectBudgets(prepared, 24000, 450, 12000)
  const input = [
    `周期：${weeklyPeriodText(range)}`,
    `已读取日报 ${items.length} 天，缺日报 ${missing.length} 天`,
    ...prepared.map((entry, index) => {
      const counts = `${entry.days} 天有记录` + (entry.project.sessions ? `，${entry.project.sessions} 个会话` : '')
      return `【${entry.project.token}】${entry.project.name}（${counts}）\n${summarizeDailySections(entry.body, budgets[index])}`
    }),
  ].join('\n\n')
  const system = (scope === 'study' ? STUDY_WEEKLY_SYSTEM : WEEKLY_SYSTEM) + SUMMARY_WRITING_RULES
  meta.promptHash = sha256(system).slice(0, 8)
  let blocks = []
  let plan = '暂无明确计划。'
  let modelSucceeded = false
  try {
    const out = await callModelWithRetry(rt, system, input, 4800)
    const sections = splitReportSections(normalizeMarkdown(cleanModelText(out.text)))
    const work = sections.find(section => weeklySectionKind(section.title) === 'work')
    blocks = work ? parseWeeklyProjects(work.lines).map(project => ({
      title: project.title,
      lines: (project.details.length ? project.details : [project.lead].filter(Boolean)).map((line, index) => `${index + 1}. ${line}`),
    })).filter(block => block.lines.length) : []
    const plans = sections.find(section => weeklySectionKind(section.title) === 'plan')
    if (plans) {
      plan = weeklyPlanText(parseWeeklyPlans(plans.lines).flatMap(group => {
        if (!group.project) return [group]
        const matched = projects.find(project => projectMatchesLabel(project, group.project))
        return matched ? [{ ...group, project: matched.name }] : []
      }))
    }
    modelSucceeded = true
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
  } catch (error) {
    meta.model = { fallback: true, error: String((error && error.message) || error).slice(0, 240) }
  }
  const matchedAny = modelSucceeded && projects.some(project => Boolean(matchProjectBlock(blocks, project)))
  const body = []
  for (const project of projects) {
    const block = matchProjectBlock(blocks, project)
    if (block) {
      body.push(projectBlockText(block, project.name))
      continue
    }
    if (matchedAny && isHollowDailyProject(project)) continue
    meta.model.fallback = true
    body.push(reportProjectBlocks(projectFallbackWeekly(project.token, project.blocks))
      .map(item => projectBlockText(item, project.name)).join('\n\n'))
  }
  return render(body.join('\n\n'), plan)
}

async function generate(rt, cfg, scope, period, key, trigger) {
  const roots = cfg.projectRoots[scope]
  const hasProjects = roots ? roots.length : cfg.projects.some(item => item.scope === scope)
  if (period === 'daily' && !hasProjects) {
    return { ok: false, error: 'no-project', message: '请先添加项目路径，再生成日报。' }
  }
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output', message: '请先设置报告保存位置。' }
  const startedAt = Date.now()
  const range = periodRange(period, key, scope)
  let sessions = []
  let collected = { sessions: [], report: { counts: {}, files: {}, unreadable: [], errors: [] } }

  if (period === 'daily') {
    collected = await collectSessions(rt.ctx, cfg, range, scope)
    sessions = collected.sessions
  }

  const stats = {
    sessions: sessions.length,
    turns: sessions.reduce((sum, item) => sum + item.stats.turns, 0),
    completed: sessions.reduce((sum, item) => sum + item.stats.completed, 0),
    aborted: sessions.reduce((sum, item) => sum + item.stats.aborted, 0),
    errored: sessions.reduce((sum, item) => sum + item.stats.errored, 0),
    running: sessions.reduce((sum, item) => sum + item.stats.running, 0),
    toolCalls: sessions.reduce((sum, item) => sum + item.stats.toolCalls, 0),
    errors: sessions.reduce((sum, item) => sum + item.stats.errors, 0),
  }

  const meta = {
    scope,
    period,
    key,
    version: VERSION,
    author: cfg.reportAuthor || '',
    trigger: trigger || 'manual',
    generatedAt: new Date().toISOString(),
    timeZone: TZ,
    range: { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() },
    ...(Number.isFinite(range.scanStart) && range.scanStart !== range.start
      ? { scanRange: { start: new Date(range.scanStart).toISOString(), end: new Date(range.scanEnd).toISOString() } }
      : {}),
    counts: collected.report.counts,
    unreadable: collected.report.unreadable,
    sourceErrors: collected.report.errors,
    projects: collected.report.projects,
    stats,
  }

  let text
  if (period === 'daily') {
    text = await composeDaily(rt, scope, key, range, sessions, meta, cfg)
  } else {
    const composed = await composeSpan(rt, cfg, scope, period, key, range, meta)
    if (composed.error) {
      return { ok: false, error: composed.error, message: '这几天还没有' + (scope === 'study' ? '学习' : '工作') + '日报，先生成日报再汇总。' }
    }
    text = composed.text
  }
  meta.durationMs = Date.now() - startedAt

  const name = await writeReport(cfg, scope, period, key, text, meta)

  const diagnostics = period === 'daily' ? {
    files: collected.report.files,
    syncDevices: collected.report.devices,
    excludedSessions: collected.report.excluded,
  } : undefined
  await mkdir(join(rt.dataRoot, 'logs', 'report'), { recursive: true })
  await writeFile(
    join(rt.dataRoot, 'logs', 'report', `${scope}-${period}-${key}.jsonl`),
    JSON.stringify({ at: new Date().toISOString(), trigger: meta.trigger, name, stats: meta.stats, durationMs: meta.durationMs, model: meta.model, diagnostics }) + '\n',
    { encoding: 'utf8', flag: 'a' },
  )

  return { ok: true, scope, period, key, name, text, meta }
}

async function generateProject(rt, cfg, projectPath, key, trigger) {
  const project = resolveProjectTarget(cfg, projectPath)
  if (!project) return { ok: false, error: 'no-project', message: '请先添加并选择项目文件夹。' }
  if (!(await isReadableDirectory(project.path))) {
    return { ok: false, error: 'no-project', message: '项目文件夹不存在或无法访问：' + project.path }
  }
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output', message: '请先设置报告保存位置。' }
  const startedAt = Date.now()
  const range = periodRange('weekly', key, 'project')
  const { items, missing } = await readDailyReports(cfg, 'work', range)
  if (!items.length) return { ok: false, error: 'no-daily', message: '本周还没有工作日报，先生成工作日报再汇总。' }

  const blocks = []
  const used = []
  const absent = []
  const targetNameKey = projectKeyOfName(project.name)
  for (const item of items) {
    const own = dailyProjectSections(item).filter(block => {
      if (block.key === project.key || block.keys?.includes(project.key)) return true
      const mapped = resolveSectionDisplayName(block, cfg)
      return projectKeyOfName(mapped) === targetNameKey
    })
    if (!own.length) {
      if (dayStart(item.day) >= range.start && dayStart(item.day) < range.end) absent.push(item.day)
      continue
    }
    used.push(item.day)
    blocks.push({ day: item.day, title: own[0].title, lines: own.flatMap(block => block.lines) })
  }
  if (!blocks.length) {
    return {
      ok: false,
      error: 'no-project-daily',
      message: '本周工作日报中没有「' + project.sourceName + '」项目的记录。请确认该项目已纳入工作项目范围，且本周有工作日报。',
    }
  }

  const meta = {
    scope: 'project',
    period: 'weekly',
    key,
    version: VERSION,
    author: cfg.reportAuthor || '',
    project: { name: project.name, sourceName: project.sourceName, path: project.path },
    trigger: trigger || 'manual',
    generatedAt: new Date().toISOString(),
    timeZone: TZ,
    range: { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() },
    scanRange: { start: new Date(range.scanStart).toISOString(), end: new Date(range.scanEnd).toISOString() },
    dailies: { used, missing, absent },
  }
  const incompleteDays = items.filter(item => item.meta?.sourceErrors?.length || item.meta?.unreadable?.length).map(item => item.day)
  if (incompleteDays.length) {
    meta.sourceErrors = [{ source: 'daily', message: '以下日报有会话读取错误：' + incompleteDays.map(day => day.slice(5)).join('、') }]
  }

  const input = buildProjectInput(project, blocks, missing, absent, 12000, range)
  const system = PROJECT_WEEKLY_SYSTEM + SUMMARY_WRITING_RULES
  meta.promptHash = sha256(system).slice(0, 8)
  let text
  try {
    const out = await callModelWithRetry(rt, system, input, 4800)
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
    text = projectHeaderOf(project, range, meta) + formatProjectWeekly(cleanModelText(out.text), project.name, project.sourceName) + '\n'
  } catch (error) {
    meta.model = { fallback: true, error: String((error && error.message) || error).slice(0, 240) }
    text = projectHeaderOf(project, range, meta) + projectFallbackWeekly(project.name, blocks) + '\n'
  }
  meta.durationMs = Date.now() - startedAt

  const name = await writeReport(cfg, 'project', 'weekly', key, text, meta, project)
  await mkdir(join(rt.dataRoot, 'logs', 'report'), { recursive: true })
  await writeFile(
    join(rt.dataRoot, 'logs', 'report', `project-${projectSegment(project.sourceName)}-weekly-${key}.jsonl`),
    JSON.stringify({ at: new Date().toISOString(), trigger: meta.trigger, name, project: meta.project, dailies: meta.dailies, durationMs: meta.durationMs, model: meta.model }) + '\n',
    { encoding: 'utf8', flag: 'a' },
  )
  return { ok: true, scope: 'project', period: 'weekly', key, project: { ...project }, name, text, meta }
}

async function generateAllProjects(rt, cfg, key, trigger) {
  if (!cfg.projectReports.length) return { ok: false, error: 'no-project', message: '请先添加项目。' }
  if (!cfg.outputs.length) return { ok: false, error: 'no-output', message: '请先设置报告保存位置。' }
  const results = []
  for (const item of cfg.projectReports) {
    const project = projectOf(item, cfg)
    const result = await generateProject(rt, cfg, project.path, key, trigger)
    results.push({
      project: { name: project.name, sourceName: project.sourceName, path: project.path },
      ok: Boolean(result.ok),
      error: result.error || null,
      message: result.message || null,
      name: result.name || null,
    })
  }
  const generated = results.filter(item => item.ok).length
  return { ok: true, key, generated, failed: results.length - generated, results }
}

function saveDraft(cfg, scope, period, key, text, project = null) {
  return withReportWrite(() => saveDraftUnlocked(cfg, scope, period, key, text, project))
}

async function saveDraftUnlocked(cfg, scope, period, key, text, project = null) {
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output' }
  const dir = reportDir(cfg.outputs[0], scope, period, key, project)
  await mkdir(dir, { recursive: true })
  const original = await currentDraft(cfg, scope, period, key, null, project)
  const existing = await readdir(dir).catch(() => [])
  let index = 1
  while (existing.includes(`edit-${index}.md`)) index += 1
  const name = `edit-${index}.md`
  const metadata = inheritedReportMeta(original.meta)
  const reportId = original.reportId || name
  for (const root of cfg.outputs) {
    const target = reportDir(root, scope, period, key, project)
    await writeCurrentReport(target, text, metadata, { current: name, reportId, kind: 'edit', updatedAt: new Date().toISOString() })
  }
  return { ok: true, name }
}

function finalize(cfg, scope, period, key, project = null) {
  return withReportWrite(() => finalizeUnlocked(cfg, scope, period, key, project))
}

async function finalizeUnlocked(cfg, scope, period, key, project = null) {
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output' }
  const draft = await currentDraft(cfg, scope, period, key, null, project)
  if (!draft.name) return { ok: false, error: 'nothing-to-finalize' }
  if (draft.name === 'final.md') return { ok: true, name: 'final.md', at: draft.meta?.final?.at }
  const at = new Date().toISOString()
  const metadata = { ...inheritedReportMeta(draft.meta), final: { at, from: draft.name } }
  for (const root of cfg.outputs) {
    const target = reportDir(root, scope, period, key, project)
    await writeCurrentReport(target, draft.text, metadata, { current: 'final.md', reportId: draft.reportId, kind: 'final', updatedAt: at })
  }
  return { ok: true, name: 'final.md', at }
}

/* -------------------------------- 定时 -------------------------------- */

async function projectReportExists(cfg, project, key) {
  if (!cfg.outputs.length) return false
  const draft = await currentDraft(cfg, 'project', 'weekly', key, null, project)
  return Boolean(draft.name)
}

async function hasProjectReport(cfg, project, key) {
  if (!cfg.outputs.length) return false
  const dir = reportDir(cfg.outputs[0], 'project', 'weekly', key, project)
  const drafts = await listDrafts(dir)
  if (drafts.some(item => item.name === 'final.md')) return true
  const draft = await currentDraft(cfg, 'project', 'weekly', key, null, project)
  if (!draft.name) return false
  const pointer = await loadJson(join(dir, 'current.json'), null)
  if (pointer?.current === draft.name && pointer.kind && pointer.kind !== 'draft') return true
  if (!draft.meta?.draftSha256 || draft.text === null) return true
  return draft.sha !== draft.meta.draftSha256
}

/** 项目周报按项目各自的 cron 运行；没被改过的当前稿可以刷新。 */
async function runProjectTasks(rt, cfg, now) {
  if (!cfg.projectReports.length) return
  const state = await loadJson(stateFile(), {})
  const minute = String(Math.floor(now / 60_000))
  for (const item of cfg.projectReports) {
    const project = projectOf(item, cfg)
    const task = projectScheduleOf(cfg, project)
    if (!task.enabled) continue
    const cron = parseCron(task.cron)
    if (!cron || !cronMatches(cron, now)) continue
    const id = 'project:' + projectKeyOfName(project.sourceName) + ':weekly'
    const key = scheduledKey('weekly', now)
    if (state.tasks?.[id]?.lastMinute === minute) continue
    let entry = { ...state.tasks?.[id], lastMinute: minute, lastKey: key }
    try {
      if (await hasProjectReport(cfg, project, key)) {
        entry = { ...entry, skipped: key }
      } else {
        const result = await generateProject(rt, cfg, project.path, key, 'schedule')
        if (!result?.ok) throw new Error(result?.message || result?.error || 'generation-failed')
        entry = { ...entry, lastRunAt: new Date(now).toISOString(), lastError: null }
      }
    } catch (error) {
      entry = { ...entry, lastError: String(error?.message || error).slice(0, 300), lastErrorAt: new Date(now).toISOString() }
    }
    state.tasks = { ...state.tasks, [id]: entry }
    await saveJson(stateFile(), state)
  }
}

async function tick(rt) {
  if (rt.running) return
  rt.running = true
  try {
    const cfg = await loadConfig(rt)
    const state = await loadJson(stateFile(), {})
    await runDueTasks(cfg.schedules, state, Date.now(), {
      hasReport: async ({ scope, period, key }) => {
        const dir = cfg.outputs.length ? reportDir(cfg.outputs[0], scope, period, key) : null
        if (!dir) return false
        const drafts = await listDrafts(dir)
        // 定稿了就不再自动改。
        if (drafts.some(item => item.name === 'final.md')) return true
        const draft = await currentDraft(cfg, scope, period, key)
        if (!draft.name) return false
        const pointer = await loadJson(join(dir, 'current.json'), null)
        if (pointer?.current === draft.name && pointer.kind && pointer.kind !== 'draft') return true
        // 草稿被人改过才跳过；没人动过就让定时任务刷新成最新一天的内容。
        if (!draft.meta?.draftSha256 || draft.text === null) return true
        return draft.sha !== draft.meta.draftSha256
      },
      generate: ({ scope, period, key }) => generate(rt, cfg, scope, period, key, 'schedule'),
      persist: (nextState) => saveJson(stateFile(), nextState),
    })
    await runProjectTasks(rt, cfg, Date.now())
  } finally {
    rt.running = false
  }
}

/* -------------------------------- HTTP -------------------------------- */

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

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trim()
}

function pickPeriod(value) {
  return PERIODS.includes(value) ? value : 'daily'
}

function pickScope(value) {
  return value === 'study' ? 'study' : value === 'project' ? 'project' : 'work'
}

function pickKey(period, value) {
  if (typeof value !== 'string') return currentKey(period)
  const key = value.trim()
  try {
    periodRange(period, key)
    return key
  } catch (_error) {
    return currentKey(period)
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const dataRoot = resolve(String(config.dataRoot || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'personal-workspace')))
  const root = resolve(String(config.root || join(dataRoot, 'reports')))
  const rt = {
    ctx,
    dataRoot,
    root,
    maxSessions: Number.isFinite(config.maxSessions) && config.maxSessions > 0 ? Math.max(1, Math.floor(config.maxSessions)) : MAX_SESSIONS,
    running: false,
  }

  registerInteractionReview(rt, {
    loadSources: () => loadConfig(rt),
    collect: (cfg, range) => collectSessions(ctx, cfg, range, 'work', { allProjects: true }),
    model: (system, input) => callModelWithRetry(rt, system, input, 8000),
  })

  ctx.effect(() => {
    let alive = true
    const boot = async () => {
      const cfg = await loadConfig(rt)
      if (!cfg.migrated) {
        const moved = await migrateLegacy(rt, cfg.outputs[0] || rt.root)
        await saveJson(configFile(), { ...(await loadJson(configFile(), {})), migrated: true, migratedAt: new Date().toISOString(), migratedCount: moved })
      }
      const scopeCfg = await loadConfig(rt)
      if (!scopeCfg.scopesMigrated) {
        const movedScopes = await migrateScopes(scopeCfg.outputs[0] || rt.root)
        await saveJson(configFile(), { ...(await loadJson(configFile(), {})), scopesMigrated: true, scopesMigratedAt: new Date().toISOString(), scopesMigratedCount: movedScopes })
      }
      if (!alive) return
      await tick(rt)
    }
    boot().catch(() => {})
    const timer = setInterval(() => {
      tick(rt).catch(() => {})
    }, 30_000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, 'daily-report.scheduler')

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/status',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        try {
          const url = new URL(req.url, 'http://local')
          const scope = pickScope(url.searchParams.get('scope'))
          const period = scope === 'project' ? 'weekly' : pickPeriod(url.searchParams.get('period'))
          const key = pickKey(period, url.searchParams.get('key'))
          const cfg = await loadConfig(rt)
          if (scope === 'project') {
            return send(res, 200, await readProjectStatus(rt, cfg, url.searchParams.get('project'), key, url.searchParams.get('file')))
          }
          send(res, 200, await readStatus(rt, cfg, scope, period, key, url.searchParams.get('file')))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.status-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/generate',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const scope = pickScope(parsed.scope)
          const cfg = await loadConfig(rt)
          if (scope === 'project') {
            return send(res, 200, await generateProject(rt, cfg, parsed.project, pickKey('weekly', parsed.key), 'manual'))
          }
          const period = pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          send(res, 200, await generate(rt, cfg, scope, period, key, 'manual'))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.generate-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/generate-all',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const key = pickKey('weekly', parsed.key)
          const cfg = await loadConfig(rt)
          send(res, 200, await generateAllProjects(rt, cfg, key, 'manual'))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.generate-all-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact', path: '/report/annotations/inspect-refs',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req) || '{}')
          const refPaths = normalizeRefPaths(body.refPaths)
          const refs = await inspectAnnotationReferences(refPaths)
          send(res, 200, { ok: true, refs })
        } catch (_error) {
          send(res, 500, { ok: false, error: 'inspect-failed', message: '参考路径校验失败' })
        }
      },
    }),
    'daily-report.annotations-inspect-refs-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact', path: '/report/revise',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req) || '{}')
          send(res, 200, await reviseReport(rt, await loadConfig(rt), body))
        } catch (_error) {
          send(res, 500, { ok: false, message: '修改未完成，请刷新检查正文和批注后重试。' })
        }
      },
    }),
    'daily-report.revise-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/save',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const scope = pickScope(parsed.scope)
          const period = scope === 'project' ? 'weekly' : pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          const text = typeof parsed.text === 'string' ? parsed.text : ''
          if (!text.trim()) return send(res, 400, { ok: false, error: 'empty' })
          const cfg = await loadConfig(rt)
          const project = scope === 'project' ? resolveProjectTarget(cfg, parsed.project) : null
          if (scope === 'project' && !project) return send(res, 400, { ok: false, error: 'no-project' })
          send(res, 200, await saveDraft(cfg, scope, period, key, text, project))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.save-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/finalize',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const scope = pickScope(parsed.scope)
          const period = scope === 'project' ? 'weekly' : pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          const cfg = await loadConfig(rt)
          const project = scope === 'project' ? resolveProjectTarget(cfg, parsed.project) : null
          if (scope === 'project' && !project) return send(res, 400, { ok: false, error: 'no-project' })
          send(res, 200, await finalize(cfg, scope, period, key, project))
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.finalize-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/config',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        try {
          if (req.method === 'GET') {
            const cfg = await loadConfig(rt)
            return send(res, 200, { ok: true, sources: cfg.sources, outputs: cfg.outputs, projects: cfg.projects, projectRoots: cfg.projectRoots, projectReports: cfg.projectReports, reportNames: cfg.reportNames, projectSchedules: cfg.projectSchedules, schedule: cfg.schedule, schedules: cfg.schedules })
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const cfg = await updateConfig(rt, parsed)
          if (cfg && cfg.ok === false) return send(res, 400, cfg)
          send(res, 200, { ok: true, sources: cfg.sources, outputs: cfg.outputs, projects: cfg.projects, projectRoots: cfg.projectRoots, projectReports: cfg.projectReports, reportNames: cfg.reportNames, projectSchedules: cfg.projectSchedules, schedule: cfg.schedule, schedules: cfg.schedules })
        } catch (error) {
          send(res, 400, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.config-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/annotations',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        try {
          const cfg = await loadConfig(rt)
          if (req.method === 'GET') {
            const url = new URL(req.url, 'http://local')
            const scope = pickScope(url.searchParams.get('scope'))
            const period = scope === 'project' ? 'weekly' : pickPeriod(url.searchParams.get('period'))
            const key = pickKey(period, url.searchParams.get('key'))
            if (scope === 'project') {
              const project = resolveProjectTarget(cfg, url.searchParams.get('project'))
              if (!project) return send(res, 200, { ok: true, items: [], file: null, draft: { name: null, sha: null } })
              return send(res, 200, await readAnnotations(cfg, scope, period, key, null, project))
            }
            return send(res, 200, await readAnnotations(cfg, scope, period, key))
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const result = await createAnnotation(cfg, parsed)
          send(res, result.ok === false ? 400 : 200, result)
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.annotations-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/annotations/edit',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const cfg = await loadConfig(rt)
          const result = await editAnnotation(cfg, parsed)
          send(res, result.ok === false ? 400 : 200, result)
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.annotations-edit-route',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/report/annotations/remove',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const cfg = await loadConfig(rt)
          const result = await removeAnnotation(cfg, parsed)
          send(res, result.ok === false ? 400 : 200, result)
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    }),
    'daily-report.annotations-remove-route',
  )
}
