/**
 * 报告插件 · 宿主半部
 *
 * 一份扫描，三种周期：
 *   日报 —— 逐轮明细，支持独立 cron 定时生成；
 *   周报 / 月报 —— 汇总日报，支持独立 cron 定时生成。
 *
 * 来源：dsh 会话（宿主日志）、Codex、Claude Code，来源目录可在面板里增删。
 * 输出：一个或多个目录，第一份为主库，其余各写一份同样的报告。
 *
 * 三条硬规矩（沿用 V1 方案）：
 *  - 只统计 Asia/Shanghai 时间窗内的事件，完成以 turn/end 的 completed 为准；
 *  - 自动续跑、运行时上下文这类注入消息不算用户请求，不能进正文；
 *  - 手改过的稿子不覆盖，另存新版本。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectClaudeRange } from './claude-source.js'
import { collectCodexRange } from './codex-source.js'
import { matchProject } from './project-scope.js'
import { DEFAULT_CRONS, parseCron, nextCronAt, normalizeSchedules, runDueTasks } from './report-schedule.js'
import { collectArchiveRange, collectWorkBuddyRange, mergeSessionEntries } from './sync-source.js'
import { refreshArchive } from './sync-git.js'

export const inject = ['sessionQuery', 'webServer']

const VERSION = '0.8.0'
// 生成报告不需要长时间推理；默认档位会把预算耗在思考上，导致正文被截断。
const REPORT_REASONING_EFFORT = 'low'

// 批注：单期条数、单条长度。够用即可，超了让人先整理。
const ANNOTATION_LIMIT = 200
const ANNOTATION_NOTE_LIMIT = 2000
const ANNOTATION_QUOTE_LIMIT = 600
const ANNOTATION_BLOCK_LIMIT = 800
const TZ = 'Asia/Shanghai'
const DAY = 86_400_000
const MAX_TURNS_PER_SESSION = 400
const MAX_SESSIONS = 200
const MAX_ROOTS = 8
const MAX_SOURCES = 12
const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))

const PERIODS = ['daily', 'weekly', 'monthly']
const SOURCE_LABEL = { dsh: 'dsh', codex: 'Codex', claude: 'Claude Code', workbuddy: 'WorkBuddy', sync: '同步会话仓库', unknown: '未识别' }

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

function weekdayOf(ms) {
  return WEEKDAYS[new Date(ms).getDay()]
}

function isoWeekOf(ms) {
  const at = new Date(ms)
  const thursday = new Date(at.getFullYear(), at.getMonth(), at.getDate())
  thursday.setDate(thursday.getDate() - ((thursday.getDay() + 6) % 7) + 3)
  const firstThursday = new Date(thursday.getFullYear(), 0, 4)
  firstThursday.setDate(firstThursday.getDate() - ((firstThursday.getDay() + 6) % 7) + 3)
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * DAY))
  return { year: thursday.getFullYear(), week }
}

function weekStart(year, week) {
  const jan4 = new Date(year, 0, 4)
  const monday = new Date(year, 0, 4 - ((jan4.getDay() + 6) % 7))
  monday.setDate(monday.getDate() + (week - 1) * 7)
  monday.setHours(0, 0, 0, 0)
  return monday.getTime()
}

function monthStart(year, month) {
  return new Date(year, month - 1, 1, 0, 0, 0, 0).getTime()
}

function spanLabel(start, end) {
  const from = new Date(start)
  const to = new Date(end - DAY)
  const sameYear = from.getFullYear() === to.getFullYear()
  const head = (sameYear ? '' : from.getFullYear() + '年') + (from.getMonth() + 1) + '月' + from.getDate() + '日'
  const tail = (sameYear ? '' : to.getFullYear() + '年') + (to.getMonth() + 1) + '月' + to.getDate() + '日'
  return head + ' – ' + tail
}

function periodKey(period, ms) {
  if (period === 'daily') return dayOf(ms)
  if (period === 'monthly') {
    const at = new Date(ms)
    return at.getFullYear() + '-' + String(at.getMonth() + 1).padStart(2, '0')
  }
  const { year, week } = isoWeekOf(ms)
  return year + '-W' + String(week).padStart(2, '0')
}

function periodRange(period, key) {
  if (period === 'daily') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error('bad-key')
    const start = dayStart(key)
    return { start, end: start + DAY, label: key + ' ' + weekdayOf(start) }
  }
  if (period === 'weekly') {
    const match = /^(\d{4})-W(\d{2})$/.exec(key)
    if (!match) throw new Error('bad-key')
    const start = weekStart(Number(match[1]), Number(match[2]))
    // 一周只算周一到周五，周六周日不进周报。
    const end = start + 5 * DAY
    return { start, end, label: spanLabel(start, end) }
  }
  const match = /^(\d{4})-(\d{2})$/.exec(key)
  if (!match) throw new Error('bad-key')
  const start = monthStart(Number(match[1]), Number(match[2]))
  const end = monthStart(Number(match[1]), Number(match[2]) + 1)
  return { start, end, label: match[1] + '年' + Number(match[2]) + '月' }
}

/** 面板上给人看的标签：都带年份，星期单独拆出来。 */
function shortLabelOf(period, key, range) {
  const start = new Date(range.start)
  if (period === 'daily') {
    return {
      text: start.getFullYear() + '年' + (start.getMonth() + 1) + '月' + start.getDate() + '日',
      weekday: weekdayOf(range.start),
    }
  }
  if (period === 'weekly') {
    const end = new Date(range.end - DAY)
    const head = start.getFullYear() + '年' + (start.getMonth() + 1) + '月' + start.getDate() + '日'
    const tail = (end.getFullYear() === start.getFullYear() ? '' : end.getFullYear() + '年') + (end.getMonth() + 1) + '月' + end.getDate() + '日'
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
  if (existsSync(join(path, '.session-archive.json')) || existsSync(join(path, '.git'))) return 'sync'
  if (/[\\/]\.workbuddy(?:-ai)?[\\/]/i.test(path)) return 'workbuddy'
  let entries = []
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (_error) {
    return 'unknown'
  }
  if (entries.some((entry) => /^session\..+\.jsonl(\.zstd)?$/.test(entry.name))) return 'dsh'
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
      kind: ['codex', 'claude', 'workbuddy', 'sync'].includes(kind) ? kind : 'unknown',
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

/** 项目工作区：只有这些文件夹里的会话才算工作。 */
function normalizeProjects(list) {
  const seen = new Set()
  const projects = []
  for (const item of Array.isArray(list) ? list : []) {
    const raw = typeof item === 'string' ? { path: item } : item || {}
    const value = String(raw.path || '').trim()
    if (!value || !isAbsolute(value)) continue
    const path = resolve(value)
    if (seen.has(path.toLowerCase())) continue
    seen.add(path.toLowerCase())
    projects.push({
      id: 'ws-' + createHash('sha1').update(path.toLowerCase()).digest('hex').slice(0, 8),
      name: String(raw.name || '').trim() || basename(path) || path,
      path,
      scope: raw.scope === 'study' ? 'study' : 'work',
    })
    if (projects.length >= 20) break
  }
  return projects
}

function defaultConfig(rt) {
  return {
    version: 6,
    sources: defaultSources(),
    outputs: [resolve(rt.root)],
    projects: [],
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
  const cfg = {
    sources: normalizeSources(Array.isArray(raw.sources) ? raw.sources : defaultSources()),
    outputs: normalizeOutputs(raw.outputs, rt.root),
    projects: normalizeProjects(Array.isArray(raw.projects) ? raw.projects : []),
    schedules,
    schedule: schedules.work.daily,
    migrated: Boolean(raw.migrated),
    scopesMigrated: Boolean(raw.scopesMigrated),
  }
  if (!exists) await saveJson(file, defaultConfig(rt))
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
    schedule: cfg.schedule,
    schedules: cfg.schedules,
    migrated: cfg.migrated,
    scopesMigrated: cfg.scopesMigrated,
  }
  if (patch && Array.isArray(patch.sources)) {
    const prepared = []
    for (const item of patch.sources) {
      const row = typeof item === 'string' ? { path: item } : { ...(item || {}) }
      if (!row.kind && typeof row.path === 'string' && row.path && isAbsolute(row.path)) {
        row.kind = await detectKind(row.path)
      }
      prepared.push(row)
    }
    next.sources = normalizeSources(prepared)
  }
  if (patch && Array.isArray(patch.outputs)) next.outputs = normalizeOutputs(patch.outputs, rt.root)
  if (patch && Array.isArray(patch.projects)) next.projects = normalizeProjects(patch.projects)
  if (patch && patch.schedule && typeof patch.schedule === 'object') {
    const scope = patch.schedule.scope === undefined ? 'work' : patch.schedule.scope
    const period = patch.schedule.period === undefined ? 'daily' : patch.schedule.period
    if (!['work', 'study'].includes(scope) || !PERIODS.includes(period)) return { ok: false, error: 'bad-schedule' }
    const current = cfg.schedules[scope][period]
    const cron = parseCron(patch.schedule.cron === undefined ? current.cron : patch.schedule.cron)
    if (!cron) return { ok: false, error: 'bad-cron', message: '请输入有效的五段式 cron 表达式' }
    next.schedules = {
      ...cfg.schedules,
      [scope]: { ...cfg.schedules[scope], [period]: { enabled: patch.schedule.enabled === undefined ? current.enabled : Boolean(patch.schedule.enabled), cron: cron.text } },
    }
  }
  next.version = 6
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

function newTurn(at, index) {
  return { index, startedAt: at, endedAt: null, endKind: null, requests: [], actions: [], results: [], errors: [] }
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
      current = newTurn(time, turns.length + 1)
      turns.push(current)
    }
    return current
  }

  for (const event of events) {
    if (!event || typeof event.time !== 'number') continue
    if (event.type === 'turn/start') {
      if (event.data?.synthetic && current?.internal) continue
      current = newTurn(event.time, turns.length + 1)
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
        if (text) turn.results.push({ text: clip(text, 600), seq: event.seq })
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
      host.continued = (host.continued || 0) + 1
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
    turns,
    stats: statsOf(turns),
    products: productsOf(turns),
    firstAt: turns.length > 0 ? turns[0].startedAt : null,
    lastAt: turns.length > 0 ? Math.max(...turns.map((turn) => turn.endedAt || turn.startedAt)) : null,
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
async function collectSessions(ctx, cfg, range, scope) {
  const sessions = []
  const report = { counts: { dsh: 0, codex: 0, claude: 0, workbuddy: 0 }, files: {}, unreadable: [], errors: [], excluded: 0, projects: {}, devices: [] }
  const keep = (entry) => {
    const match = matchProject(entry.cwd, cfg.projects, scope)
    if (!match.matched) {
      report.excluded += 1
      return false
    }
    if (match.project) {
      entry.project = match.project.name
      report.projects[match.project.name] = (report.projects[match.project.name] || 0) + 1
    }
    return true
  }

  for (const source of cfg.sources) {
    if (!source.enabled) continue
    if (source.kind === 'workbuddy') {
      const out = await collectWorkBuddyRange(source.path, range.start, range.end)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, buildDshTurns(session.events, range))
        if (entry.turns.length && keep(entry)) sessions.push(entry)
      }
      report.unreadable.push(...out.errors.map(item => ({ source: 'workbuddy', ...item })))
      report.files.workbuddy = out.sessions.length
      continue
    }
    if (source.kind === 'sync') {
      // Versioned on-disk export. Collector refresh uses the same repository lock as the sync panel.
      try { await refreshArchive(source.path) } catch (error) {
        report.errors.push({ source: 'sync', message: '拉取失败，读取已有档案：' + error.message })
      }
      try {
        const out = await collectArchiveRange(source.path, range.start, range.end)
        report.devices.push(...out.devices)
        for (const device of out.devices) {
          // 空闲设备长时间没有新会话是正常的，不当作缺数据；只有采集记录明确报错才提示。
          if (device.errors?.length) report.errors.push({ source: 'sync', message: device.deviceId + ' 采集记录存在失败，可能有未上传消息' })
        }
        report.unreadable.push(...out.errors.map(item => ({ source: 'sync', ...item })))
        report.files.sync = (report.files.sync || 0) + out.sessions.length
        for (const session of out.sessions) {
          const entry = sessionEntry(session, buildDshTurns(session.events, range))
          if (entry.turns.length && keep(entry)) sessions.push(entry)
        }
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
      for (const record of records.slice(0, cfg.maxSessions)) {
        const id = record.header && record.header.id
        if (!id) continue
        let events = []
        try {
          const snapshot = await ctx.sessionQuery.readSession(id)
          events = (snapshot && snapshot.events) || []
        } catch (error) {
          report.unreadable.push({ source: 'dsh', id, message: String((error && error.message) || error).slice(0, 160) })
          continue
        }
        const active = events.some((event) => event && typeof event.time === 'number' && event.time >= range.start && event.time < range.end)
        if (!active) continue
        const turns = buildDshTurns(events, range)
        if (turns.length === 0) continue
        const title = titleOf(events) || (turns[0].requests[0] ? clip(turns[0].requests[0].text, 40) : '会话 ' + String(id).slice(-6))
        const entry = sessionEntry({ id, title, cwd: (record.header && record.header.cwd) || '' }, turns)
        if (!keep(entry)) continue
        sessions.push(entry)
        report.counts.dsh += 1
      }
      continue
    }

    if (source.kind === 'codex') {
      const out = await collectCodexRange({ root: source.path, start: range.start, end: range.end })
      report.files.codex = (report.files.codex || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (!keep(entry)) continue
        sessions.push(entry)
        report.counts.codex += 1
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: 'codex', ...item })
      continue
    }

    if (source.kind === 'claude') {
      const out = await collectClaudeRange({ root: source.path, start: range.start, end: range.end })
      report.files.claude = (report.files.claude || 0) + (out.files || 0)
      for (const session of out.sessions) {
        const entry = sessionEntry(session, mergeContinuations(session.turns))
        if (!keep(entry)) continue
        sessions.push(entry)
        report.counts.claude += 1
      }
      for (const item of out.unreadable || []) report.unreadable.push({ source: 'claude', ...item })
    }
  }

  const merged = mergeSessionEntries(sessions, sessionEntry)
  report.counts = { dsh: 0, codex: 0, claude: 0, workbuddy: 0 }
  report.projects = {}
  for (const entry of merged) {
    report.counts[entry.source] = (report.counts[entry.source] || 0) + 1
    if (entry.project) report.projects[entry.project] = (report.projects[entry.project] || 0) + 1
  }
  return { sessions: merged, report }
}

/* -------------------------------- 排稿 -------------------------------- */

function summarizeActions(turn) {
  const counts = new Map()
  for (const action of turn.actions) counts.set(action.name, (counts.get(action.name) || 0) + 1)
  if (counts.size === 0) return '无工具调用'
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count]) => (count > 1 ? name + '×' + count : name))
    .join('、')
}

function coverageLine(meta) {
  const counts = meta.counts || {}
  const parts = []
  for (const key of ['dsh', 'codex', 'claude', 'workbuddy']) {
    if (counts[key]) parts.push((SOURCE_LABEL[key] || key) + ' ' + counts[key] + ' 个')
  }
  return parts.length > 0 ? parts.join('、') : '无'
}

function renderDaily(period, key, sessions, meta) {
  const lines = []
  const range = periodRange(period, key)
  const totals = meta.stats
  lines.push(`# ${range.label} 工作日报`, '')
  lines.push(`> 机器汇总，未经模型改写。生成于 ${new Date(meta.generatedAt).toLocaleString('zh-CN', { hour12: false })}。`, '')
  lines.push('## 覆盖范围', '')
  lines.push(`- 来源：${coverageLine(meta)}`)
  for (const issue of meta.sourceErrors || []) lines.push('- **数据可能不完整：** ' + clip(issue.message, 220))
  lines.push(`- 轮次：${totals.turns} 轮，完成 ${totals.completed}，中断 ${totals.aborted}，未见收尾 ${totals.running}`)
  lines.push(`- 工具调用 ${totals.toolCalls} 次，报错 ${totals.errors} 次；轮次级失败 ${totals.errored} 轮`)
  if (meta.unreadable && meta.unreadable.length > 0) {
    lines.push(`- **来源缺失：${meta.unreadable.length} 个读不到**`)
    for (const item of meta.unreadable.slice(0, 5)) lines.push(`  - \`${item.id || item.path}\`：${clip(item.message, 100)}`)
  }
  lines.push('')

  lines.push('## 完成事项', '')
  const completed = sessions.filter((session) => session.turns.some((turn) => turn.endKind === 'completed'))
  if (completed.length === 0) lines.push('- 这一天没有以 completed 结束的轮次。', '')
  for (const session of completed) {
    lines.push(`### ${session.title || session.id}`, '')
    for (const turn of session.turns) {
      if (turn.endKind !== 'completed') continue
      const request = turn.requests[0] ? turn.requests[0].text : '（没有用户请求）'
      const result = turn.results.length > 0 ? turn.results[turn.results.length - 1].text : ''
      lines.push(`- **${clockOf(turn.startedAt)}–${clockOf(turn.endedAt || turn.startedAt)}** ${clip(request, 140)}`)
      if (turn.actions.length > 0) lines.push(`  - 动作：${summarizeActions(turn)}`)
      if (result) lines.push(`  - 结论：${clip(result, 220)}`)
      const files = productsOf([turn])
      if (files.length > 0) lines.push(`  - 产物：${files.slice(0, 4).map((item) => '`' + shortPath(item.path) + '`').join('、')}`)
      lines.push(`  - 证据：\`${session.id}\` 第 ${turn.index} 轮`)
    }
    lines.push('')
  }

  lines.push('## 进行中 / 未见收尾', '')
  const pending = sessions.flatMap((session) =>
    session.turns
      .filter((turn) => turn.endKind === 'aborted' || turn.endKind === 'interrupted' || turn.endKind === null)
      .map((turn) => ({ session, turn })),
  )
  if (pending.length === 0) lines.push('- 无。', '')
  for (const item of pending.slice(0, 20)) {
    lines.push(`- ${clip(item.session.title || item.session.id, 30)}：${clip(item.turn.requests[0] ? item.turn.requests[0].text : '（没有请求）', 100)}（${clockOf(item.turn.startedAt)} 开始）`)
  }
  if (pending.length > 0) lines.push('')

  lines.push('## 问题与阻塞', '')
  const problems = sessions.flatMap((session) => session.turns.flatMap((turn) => turn.errors.map((error) => ({ session, turn, error }))))
  if (problems.length === 0) lines.push('- 无工具报错。', '')
  for (const item of problems.slice(0, 20)) {
    lines.push(`- \`${item.error.tool}\` 失败：${clip(item.error.message, 130)}（${clip(item.session.title || item.session.id, 24)}）`)
  }
  if (problems.length > 0) lines.push('')

  lines.push('## 产物', '')
  const products = new Map()
  for (const session of sessions) for (const product of session.products) products.set(product.path, (products.get(product.path) || 0) + product.times)
  if (products.size === 0) lines.push('- 没有可定位的写入或交付物。', '')
  for (const [path, times] of [...products.entries()].slice(0, 40)) {
    lines.push(`- \`${shortPath(path)}\`${times > 1 ? '（' + times + ' 次改动）' : ''}`)
  }
  lines.push('')
  return lines.join('\n') + '\n'
}

function shortPath(path) {
  const value = String(path || '')
  if (value.length <= 78) return value
  const parts = value.split(/[\\\\/]/)
  return '…\\\\' + parts.slice(-3).join('\\\\')
}

function baseName(path) {
  const parts = String(path).split(/[\\/]/)
  return parts[parts.length - 1] || String(path)
}


/* ------------------------------- 读写报告 ------------------------------- */

function reportDir(root, scope, period, key) {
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

async function pickDraftName(dir) {
  const existing = (await readdir(dir).catch(() => []))
  if (!existing.includes('draft.md')) return 'draft.md'
  const previous = await loadJson(join(dir, 'meta.json'), {})
  const current = await readFile(join(dir, 'draft.md'), 'utf8').catch(() => null)
  const untouched = previous.draftSha256 && current !== null && sha256(current) === previous.draftSha256
  if (untouched) return 'draft.md'
  let index = 1
  while (existing.includes(`draft-${index}.md`)) index += 1
  return `draft-${index}.md`
}

async function writeReport(cfg, scope, period, key, text, meta) {
  let primaryName = null
  for (const root of cfg.outputs) {
    const dir = reportDir(root, scope, period, key)
    await mkdir(dir, { recursive: true })
    const name = await pickDraftName(dir)
    await writeFile(join(dir, name), text, 'utf8')
    // 定稿标记要留着：重新生成只动草稿，不动 final.md。
    const previous = await loadJson(join(dir, 'meta.json'), {})
    const payload = { ...meta, ...(previous && previous.final ? { final: previous.final } : {}), draftSha256: sha256(text), output: root }
    await saveJson(join(dir, 'meta.json'), payload)
    await saveJson(join(dir, 'current.json'), { current: name, kind: 'draft', updatedAt: meta.generatedAt })
    if (!primaryName) primaryName = name
  }
  return primaryName
}

/** 当前展示的稿子：指定文件优先，其次 current.json，最后按修改时间取最新。 */
async function currentDraft(cfg, scope, period, key, file) {
  const primary = cfg.outputs[0] || null
  const dir = primary ? reportDir(primary, scope, period, key) : null
  if (!dir) return { dir: null, drafts: [], name: null, text: null, sha: null }
  const drafts = await listDrafts(dir)
  if (drafts.length === 0) return { dir, drafts, name: null, text: null, sha: null }
  const saved = await loadJson(join(dir, 'current.json'), null)
  let name = file && drafts.some((item) => item.name === file) ? file : null
  if (!name && saved && drafts.some((item) => item.name === saved.current)) name = saved.current
  if (!name) name = drafts[0].name
  const text = await readFile(join(dir, name), 'utf8').catch(() => null)
  if (text === null) return { dir, drafts, name: null, text: null, sha: null }
  return { dir, drafts, name, text, sha: sha256(text) }
}

/* ------------------------------- 批注 ------------------------------- */

function annotationFile(cfg, scope, period, key) {
  const primary = cfg.outputs[0] || null
  return primary ? join(reportDir(primary, scope, period, key), 'annotations.json') : null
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

function anchorStateOf(item, draft) {
  if (!draft || !draft.text) return 'orphan'
  if (item.draftSha && item.draftSha === draft.sha) return 'current'
  const haystack = normalizeForMatch(draft.text)
  for (const candidate of [item.quote, item.blockText]) {
    const needle = normalizeForMatch(candidate)
    if (needle && haystack.includes(needle)) return 'moved'
  }
  return 'orphan'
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
      await saveJson(file, { ...doc, updatedAt: new Date().toISOString() })
    }
    return result
  })
  annotationWriteQueue = operation.catch(() => {})
  return operation
}

async function readAnnotations(cfg, scope, period, key) {
  const file = annotationFile(cfg, scope, period, key)
  const draft = await currentDraft(cfg, scope, period, key)
  const doc = file ? await loadAnnotationFile(file) : null
  // 批注属于写下它的那版稿子：旧稿批注留在文件里，但不再随新稿显示。
  const items = (doc ? doc.items : []).filter((item) => anchorStateOf(item, draft) === 'current')
  return { ok: true, file, draft: { name: draft.name, sha: draft.sha }, items }
}

/** 只把当前稿的批注带进重新生成；新稿不继承旧稿的批注。 */
async function spanAnnotations(cfg, scope, period, key) {
  try {
    const result = await readAnnotations(cfg, scope, period, key)
    const items = result.items || []
    const text = annotationInput(items)
    return { text, count: text ? items.length : 0 }
  } catch (_error) {
    return { text: '', count: 0 }
  }
}

/** 批注正文的统一校验：去回车、去首尾空白，空或超长返回 null。 */
function normalizeNote(value) {
  const note = String(value || '').replace(/\r/g, '').trim()
  return note && note.length <= ANNOTATION_NOTE_LIMIT ? note : null
}

function annotationPayload(body, kind) {
  const note = normalizeNote(body.note)
  if (!note) return { ok: false, error: 'bad-note', message: '批注不能为空，且不超过 2000 字' }
  if (kind === 'overall') return { value: { kind, quote: '', blockText: '', heading: '', note } }
  const quote = normalizeForMatch(body.quote).slice(0, ANNOTATION_QUOTE_LIMIT)
  if (!quote) return { ok: false, error: 'bad-quote', message: '句级批注需要先选中一段文字' }
  const blockText = normalizeForMatch(body.blockText).slice(0, ANNOTATION_BLOCK_LIMIT)
  const heading = String(body.heading || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return { value: { kind, quote, blockText, heading, note } }
}

/** 三个批注写接口共用的目标解析：空间、周期、期间和文件位置。 */
function annotationTarget(cfg, body) {
  const period = pickPeriod(body.period)
  const scope = pickScope(body.scope)
  const key = pickKey(period, body.key)
  return { scope, period, key, file: annotationFile(cfg, scope, period, key) }
}

async function createAnnotation(cfg, body) {
  const target = annotationTarget(cfg, body)
  const kind = body.kind === 'overall' ? 'overall' : 'inline'
  const payload = annotationPayload(body, kind)
  if (payload.ok === false) return payload
  const draft = await currentDraft(cfg, target.scope, target.period, target.key)
  if (!draft.name) return { ok: false, error: 'no-report', message: '这一期还没有报告，先生成再批注。' }
  if (!target.file) return { ok: false, error: 'no-output', message: '请先设置报告保存位置。' }
  const meta = await loadJson(join(draft.dir, 'meta.json'), null)
  const now = new Date().toISOString()
  const item = {
    id: 'an-' + randomBytes(4).toString('hex'),
    ...payload.value,
    draftSha: draft.sha,
    draftName: draft.name,
    promptHash: (meta && meta.promptHash) || null,
    createdAt: now,
    updatedAt: now,
    status: 'open',
  }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    if (doc.items.length >= ANNOTATION_LIMIT) return { ok: false, save: false, error: 'too-many', message: '这一期的批注太多了，先整理一批再写' }
    doc.items.push(item)
    return { item }
  })
  if (outcome.ok === false) return outcome
  return { ok: true, item: { ...outcome.item, anchorState: 'current' } }
}

async function editAnnotation(cfg, body) {
  const target = annotationTarget(cfg, body)
  const id = String(body.id || '')
  if (!target.file) return { ok: false, error: 'no-report' }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    const item = doc.items.find((row) => row.id === id)
    if (!item) return { ok: false, save: false, error: 'not-found' }
    if (body.note !== undefined) {
      const note = normalizeNote(body.note)
      if (!note) return { ok: false, save: false, error: 'bad-note', message: '批注不能为空，且不超过 2000 字' }
      item.note = note
    }
    if (body.status !== undefined) {
      if (!['open', 'resolved'].includes(body.status)) return { ok: false, save: false, error: 'bad-status' }
      item.status = body.status
    }
    item.updatedAt = new Date().toISOString()
    return { item }
  })
  if (outcome.ok === false) return outcome
  return { ok: true, item: outcome.item }
}

async function removeAnnotation(cfg, body) {
  const target = annotationTarget(cfg, body)
  const id = String(body.id || '')
  if (!target.file) return { ok: false, error: 'no-report' }
  const outcome = await updateAnnotationFile(target.file, target.scope, target.period, target.key, (doc) => {
    const index = doc.items.findIndex((row) => row.id === id)
    if (index < 0) return { ok: false, save: false, error: 'not-found' }
    doc.items.splice(index, 1)
    return { removed: 1 }
  })
  if (outcome.ok === false) return outcome
  return { ok: true, removed: outcome.removed }
}

async function readStatus(rt, cfg, scope, period, key, file) {
  const range = periodRange(period, key)
  const primary = cfg.outputs[0] || null
  const draft = await currentDraft(cfg, scope, period, key, file)
  const dir = draft.dir
  const drafts = draft.drafts
  const current = draft.name
  const text = draft.text
  const meta = dir ? await loadJson(join(dir, 'meta.json'), null) : null
  const nowKey = currentKey(period)
  const state = await loadJson(stateFile(), {})

  const sources = []
  let dshSessions = null
  for (const source of cfg.sources) {
    const row = { id: source.id, kind: source.kind, label: source.label || SOURCE_LABEL[source.kind] || '其它', path: source.path, enabled: source.enabled, builtin: Boolean(source.builtin), readable: false, files: 0, note: '' }
    if (source.kind === 'dsh') {
      if (dshSessions === null) {
        try {
          dshSessions = (await rt.ctx.sessionQuery.listSessions()).length
        } catch (_error) {
          dshSessions = -1
        }
      }
      row.readable = dshSessions >= 0
      row.files = dshSessions >= 0 ? dshSessions : 0
      row.note = '宿主日志，不用填路径'
    } else if (source.kind === 'unknown') {
      row.readable = false
      row.note = '不是 Codex / Claude Code 会话目录或同步仓库'
    } else {
      const info = await countFiles(source.path)
      row.readable = info.readable
      row.files = info.files
      if (!info.readable) row.note = '目录不可读'
    }
    sources.push(row)
  }

  const outputs = []
  for (const path of cfg.outputs) {
    const info = await countReports(path)
    outputs.push({ path, scopePath: join(path, scope), primary: path === primary, readable: info.readable, files: info.files })
  }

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
    meta,
    drafts,
    config: {
      sources,
      outputs,
      projects: cfg.projects.map((item) => ({ id: item.id, name: item.name, path: item.path, scope: item.scope, readable: existsSync(item.path) })),
      schedules: cfg.schedules,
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

async function countFiles(root) {
  let files = 0
  const walk = async (dir, depth) => {
    if (depth < 0 || files > 5000) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
    if (!entries) return
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), depth - 1)
      } else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.zstd')) {
        files += 1
      }
    }
  }
  try {
    await stat(root)
  } catch (_error) {
    return { readable: false, files: 0 }
  }
  await walk(root, 5)
  return { readable: true, files }
}

async function countReports(root) {
  let files = 0
  const walk = async (dir, depth) => {
    if (depth < 0) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
    if (!entries) return
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(join(dir, entry.name), depth - 1)
      else if (entry.name.endsWith('.md')) files += 1
    }
  }
  try {
    await stat(root)
  } catch (_error) {
    return { readable: false, files: 0 }
  }
  await walk(root, 3)
  return { readable: true, files }
}

/* -------------------------------- 生成 -------------------------------- */

const REPORT_OUTLINE_RULES = '\n统一排版规则：章节只用规定名称的 ## 标题且不编号。项目/主题标题用 ### 名称：短总结（关键词，不超过 20 字），不编号；短总结不单独占一行；具体事情用 1. 2. 编号列表，一条一件事；计划、待确认、问题等条目用 - 开头列表。不使用四级标题，不混用圆点、星号或中文序号。章节、项目标题和正文之间各空一行，不用加粗文字代替标题，不重复输出报告主标题。'

// 根据 Daimonia 的 STC 通用、文档与改写规则改编；保留报告结构，不套用聊天回执。
// 来源：https://github.com/daimonia-ai/STC-Simplified-Technical-Chinese （CC BY 4.0）
const REPORT_WRITING_RULES = [
  '',
  '报告表达规范（适用于全文，优先于把内容压成一句话或固定字数的要求）：',
  '1. 读者是回顾工作或学习的人，读者可能不记得会话细节。必须让读者直接看懂做了什么、结果如何、还差什么，不得把报告写成代码变更日志、工具调用清单或提示词说明。',
  '2. 每项先写已经确认的结果或当前状态，再补必要的行动和依据。结果必须说明具体对象及变化；记录没有确认效果时，只写已完成的修改和待验证内容，不得推断收益。',
  '3. 使用常用词和自然完整的句子，一句只讲一件事。单句宜不超过 40 字，操作句宜不超过 30 字；内容复杂时拆句，不得删主语、动作、对象或必要条件来凑长度。',
  '4. 标题写具体任务或学习主题，如“让手机也能查看报告”。正文先解释功能或知识，再按需补充文件名、函数名或命令。不得只写“修改 index.js”“完成接口适配”来代替结果说明。',
  '5. 同一对象始终用同一种叫法。AI 助手统一称为“Agent（AI 助手）”，首次出现后可简称“Agent”，不得改称 AG。其他必要缩写首次出现时解释含义；不得堆叠代码标识或自造术语。',
  '6. 主语可以省略，但执行者可能混淆时必须写清“用户”“Agent”或具体系统名称。不得让读者猜“它”“该能力”“相关内容”指什么。',
  '7. 直接使用动词，不写“进行优化”“开展验证”。不用“闭环、赋能、沉淀、对齐、收敛、链路打通”等抽象行话代替具体动作和结果；有确切技术含义且不可替代的术语应解释。',
  '8. 事实、名称、数字、单位、否定词和不确定性必须保持准确。区分“修改完成”“检查通过”“实际运行成功”；保留“尚未验证”“可能”“仅”等限制，不得为表达效果编造数字或因果。',
  '9. 文件只在读者需要查找交付物或理解结果时列出，并说明文件用途。只保留关键文件名，必要的命令和代码标识保持原样，不罗列内部路径、函数和实现细节。',
  '10. 协作复盘也必须使用具体场景和日常语言。维度名称按既定规范保留，问题标题和四条说明写明发生了什么、有什么影响、下次做什么、看到什么结果算改善，不用“前置验收口径”“补齐验证闭环”等说法。',
  '11. 删掉重复结论、客套、口号和与任务无关的说明。同一事实不在多个章节复述；已有信息不够时明确缺口，不扩展成待填写模板。篇幅以说清必要事实为准，不为压缩字数丢失关键条件，也不凑条数。',
  '12. 输出前默读检查：每条能否脱离原会话理解？对象和动作是否明确？是否能把行话换成具体说法？事实和完成状态是否改变？直接输出改好的报告，不输出检查过程。下方示例仅说明写法，不得当成本期事实。',
  '写法示例：将“完成多端报告生成链路与验收口径对齐”改为“工作和学习的日、周、月报告已使用同一套建议规则。六类报告的生成入口均已检查，实际生成效果尚未验证。”（仅在这些事实都有记录时采用。）',
  '学习写法示例：将“沉淀异步机制认知”改为“学习了异步任务的执行顺序。已能解释示例中的输出顺序，还不能独立处理任务失败。”（仅在记录支持这个掌握程度时采用。）',
].join('\n')

// 工作、学习的所有报告共用复盘口径，避免不同周期逐渐偏离评价边界。
const AGENT_REVIEW_RULES = [
  '',
  'Agent 协作复盘统一规范（适用于最后的“问题与建议”或“建议”）：',
  '1. 只在以下五个维度内评价协作方式，不扩展为人格、能力或职业发展评价：',
  '- 目标与边界：是否明确要解决的问题、交付形式、使用场景和限制；只在记录支持遗漏导致偏差或返工时指出问题。',
  '- 上下文提供：是否提供或引导 Agent 获取任务必需的材料、现状和约束；只在记录支持关键上下文缺失造成错误前提时指出问题，不要求用户重复提供 Agent 已能读取的信息。',
  '- 任务组织：是否根据不确定性安排探索、实施、任务拆分与工具使用；关注关键前提未确认就大量实施等实际问题，不要求所有任务都先规划或拆分。',
  '- 过程纠偏：发现理解偏差或执行失败后是否调整；关注原因已确认仍重复无效尝试，不以交流轮数、正常探索或合理需求变化判定低效。',
  '- 结果验收：是否按目标检查交付结果，区分代码已生成、实际运行和验收通过；没有验收记录只能说尚无法确认，不能断言用户未验收。',
  '2. 五个维度是检查范围，不是必须填满的栏目。只选本期有具体证据、影响较大且可改进的 1–3 条，同类合并；没有足够依据写“记录不足以判断 Agent 使用中的具体问题”，不凑数、不打分。',
  '3. 每条使用三级标题“维度：具体问题”，下面依次用四条简短列表写“记录依据：”“问题与影响：”“下次动作：”“如何验证：”。依据指向具体任务或事件，周月报同时注明来源日期；影响必须有记录支持，影响未确认时明确说明。动作优先只给下一次可执行的一步，验证说明用什么可观察结果确认改善，不编造效率数字。',
  '4. 区分用户、Agent 和工具环境的责任。工具故障或 Agent 未遵守已有明确指令不能归咎于用户；项目待办放在计划或未完成事项，知识卡点放在还没弄懂或待巩固，不直接视为协作问题。',
  '5. 输入是经过筛选、压缩或截断的摘要。没有记录不代表没有发生，不从片段补出因果、完整过程或验收结论；证据缺失时保留不确定性或不提出该问题。',
  '6. 建议必须回应同条问题，不新增无关学习方向，不与计划重复。仅在确实解决该问题时推荐工具或 skills，不要求覆盖推荐类别；已安装状态只能依据输入清单，未知须写“安装状态未确认”，不编造名称和能力。',
  '7. 日报只描述当天具体事件，不据一次现象判断长期习惯；周报、月报按维度合并事件，只有不同日期的实际记录支持时才称重复问题或趋势。旧建议的重复出现不是问题再次发生的证据；是否执行、是否改善、是否解决均须后续记录支持，否则写尚无法确认。',
  '8. 学习报告也使用同一复盘规范；知识未掌握本身不是 Agent 使用不当。学习动作仅在能改善有证据的协作问题时进入最后的建议。复盘格式优先于其他简写要求，篇幅尽量控制在目标字数内，必要事实必须说完整。',
  '9. 记录里没有出现的动作不等于用户漏做。没有渲染检查记录、没有跑测试记录这类“缺失”，只能说明记录里没有，不能当成用户的问题写出来；只有记录中明确出现失误、返工，或用户自己说过漏做，才能作为协作问题。',
].join('\n')

const DAILY_SYSTEM = [
  '你是一名严谨的工作助理。用户会把 AI 编程助手当天的工作记录（已按任务分组、去掉原始对话噪声）交给你，请整理成一份给人看的工作日报。',
  '',
  '要求：',
  '1. 按项目/对象分组写，不要按会话或轮次罗列；同一项目的多件事合并到该项目，项目下再按具体事情编号。',
  '2. 每条说清“做了什么、结果或产出是什么”，先写结果，再用一个完整长句补充必要说明；不要拆成一串微条目。',
  '3. 只写记录里有依据的内容，不推测、不编造、不把计划写成已完成。',
  '4. 数字和结论照实保留；交付物先写用途，需要读者查找时再附关键文件名，不用文件名代替成果说明。',
  '5. 结构固定为下面三个二级标题，没有内容的小节写“无”：',
  '## 今天做了什么',
  '### 项目名：短总结',
  '1. 具体事情：……',
  '2. 具体事情：……',
  '## 未完成事项',
  '- ……',
  '## 问题与建议',
  '### 维度：具体问题',
  '- 记录依据：……',
  '6. “今天做了什么”按项目/对象分组，每项写清采取的行动和已经确认的结果或产出，不在不同小节重复；按实际项目数量写，不凑条数。项目标题用 ### 项目名：短总结，项目下用 1. 2. 编号列 1–4 件具体事情。',
  '7. “未完成事项”只写仍在推进或被阻塞的工作，说明当前状态、卡在哪里和下一步需要完成或确认的动作；记录里看不出为什么停下时写“原因未记录”，供周报追问；不把待验证写成已完成。',
  '8. 最后的“问题与建议”严格按 Agent 协作复盘统一规范检查五个维度，只选当天有依据的问题，逐条写清记录依据、问题与影响、下次动作和如何验证。',
  '9. 建议不能冒充已发生的事实或已确定的计划，不凭空判断用户能力，不写泛泛的提高效率或加强学习；证据不足时写“记录不足以判断 Agent 使用中的具体问题”。工具和 skills 推荐遵守统一复盘规范。',
  '10. 全文以 900 字以内为目标，必要的事实、条件与复盘内容必须说完整。只用二级章节标题、三级项目标题、编号条目和简短无序列表，章节之间空一行，不用表格或装饰符号。不要写一级标题，不要加总结段。',
  '11. 项目标题先写业务名称，冒号后写不超过 20 字的关键词短总结；短总结不单独占一行。例如“漏损智能体：行覆盖修正、回放可用”。项目名用记录里出现的业务名称，不要用英文目录名或内部代号当标题。',
  '12. P0、P1、批次号、函数名、配置项这类内部说法，第一次出现时用一句中文说明含义；标题里不放代号。',
  '13. 只把记录里确实发生的失误、返工或失败当作问题；记录里没出现的检查（例如没有渲染检查记录）不等于用户漏做，除非用户自己说过，不要写成问题。',
  '14. 项目标题不编号；具体事情用 1. 2. 编号。每条先写不超过 12 字的短标题，冒号后用一个 40–100 字的长句写清做了什么、结果或产出、当前状态；一条只写一件事。本条优先于通用“单句不超过 40 字”的建议。',
].join('\n')

const WEEKLY_SYSTEM = [
  '你是一名严谨的工作助理。用户会给你这一周每天的日报，请汇总成一份可以直接交给上级看的工作周报。日报是给自己看的记录，周报是给领导看的汇报：领导只关心这周做成了什么、项目到了什么程度、还剩什么风险和下周接什么，不关心中间怎么排障，也不认内部代号。',
  '',
  '要求：',
  '1. 按项目组织，不按天、不按任务罗列。项目名先归一：同一客户、系统或产品下的平台、评测、标注、回放、修 Bug 等环节都算同一个项目，只能写成一节；日报用了不同任务名，也不能拆成多个 ###。同一项目跨天、跨事项合并，只写这一周该项目的结果、状态和产出。',
  '2. 每个项目一个三级标题。项目名只能用日报里出现过的业务名称（客户、系统、产品或交付物名），不能把英文目录名、模块名或内部代号当项目名。拿不准两个名字是否同一项目时，合并到最上位的业务对象，在节内用子要点区分；不要按任务拆节。同一业务对象下的售前、评测台、回复质量评审、标注、逆向复刻等环节都算这个项目的具体事情，不能各自成节。用户批注指出两个小节是同一个项目时，按批注合并，即使日报用了不同名字。归不进任何业务对象的琐事放“其他事项”；重要但判断不出归属的放“待确认与疑问”并说明依据不足。',
  '3. 选重点和排序都看投入：数每个项目在本周日报里出现的天数，天数多的排前面；天数相同再看结果的分量。只花半小时左右的配置、迁移、拷贝、重跑这类过程性操作，合并进对应项目的一条具体事情，不单独成节，也不进本周重点。',
  '4. 内部代号必须让外行看懂。P0、P1、P2、P3、批次号、函数名、配置项、秒数不直接当标题或结论；确实要保留时先写中文含义，再用括号补代号，例如“判定放宽与人工标注（原 P0、P1）”。解释不清的代号不写。',
  '5. 进度不用“3/6”“2/4”这类内部计数，改写“已完成”“部分完成，还剩几项待确认”“未开始”，并说清剩下的是什么、卡在谁那里。',
  '6. “本周重点”3–5 条，每条一句话、一个结果、带项目名，第 1 条必须是本周投入最大的核心项目。同一项目只出现一条重点，多个结果合并成一句。不要用“并”把几件事串成一条；配置、迁入、拷贝、重跑这类过程性内容不进重点，即使已经做完。没做的检查、没验证的效果、待取的编号、待填的材料不放进重点，也不要把“尚未做视觉检查”这类自曝式说明写进正文；这类内容统一放进“待确认与疑问”。记录无法确认的判断，一律不进正文。',
  '7. 产出写本期新增或交付的那部分，不写总量。例如写“新增3页售前方案内容”，不写“24页PPT”“由21页增加到24页”或“完成版另存为24页”；发布了看板、更新了文档、新增了页面或脚本都算产出，不要用“无交付物”省事；只写最关键的 1–2 项，确实没有才写“无交付物”。',
  '8. 核心项目没做完时，只写一句当前状态和一个主要阻塞，不逐条列剩余子任务；日报里没有说明为什么停下的，在“待确认与疑问”里直接问原因，不要让“未验证”三个字把问题带过。',
  '9. “下周计划”2–4 条，按项目写，每条写清做什么、为什么现在做、依赖谁或什么。只写本周确实在推进、用户没有表示放弃的事；本周没结束的核心项目必须出现；用户已表示不打算做的不要写。只是把已经能跑通的东西再验证一遍、或看不出为什么必须做的核对与重跑，不要写进计划。要等外部确认的写成“待……确认后再……”。计划里写过的事，不要再到“待确认与疑问”里重复问一遍。',
  '10. “待确认与疑问”是留给用户自己的疑问区，不重复“当前状态”，也不重复“下周计划”。只放还没决定要不要做的事：为什么停在这里、这个结论算不算完成、下一步继续还是收尾。0–2 条即可，每条先用一句疑问句点明要确认什么，再补依据哪天的记录；数据缺口（缺哪几天日报、来源可能不全）也写在这里。没有真疑问就写“无”，不要为了凑条数把计划改写成问句。',
  '11. 只写日报里有依据的内容，不推测、不编造；数字按第 5 条改写，其他事实照实。日报里写“未确认/是否/待确认”的，不得改写成已完成或已更新，保持待确认。',
  '12. 结构固定如下，层级不要打乱，每段之间空一行：',
  '## 本周重点',
  '（3–5 条无序列表，每条一句，带项目名）',
  '## 项目进展',
  '### 项目名：短总结（关键词，不超过 20 字）',
  '1. 具体事情：用一个长句写清做了什么、结果或产出、当前状态。',
  '2. 具体事情：……',
  '（项目标题不编号；短总结放在标题冒号后，不单独占一行；每个项目 1–4 条，一条只写一件事，不要把一件事的子步骤拆成多条；按重要度排序）',
  '### 其他事项',
  '（顺手完成的小事，一两条；没有就不写这一节）',
  '## 下周计划',
  '（无序列表，2–4 条，每条带项目名）',
  '## 待确认与疑问',
  '（无序列表，0–4 条，没有写“无”）',
  '## 问题与建议',
  '（复盘本周使用 Agent 的问题与改进方法）',
  '13. 写法示例（只示意结构和分组，不要当成本周事实）：',
  '### 漏损智能体',
  '售前方案新增3页，测评标注优化及智能体逆向',
  '1. 售前方案新增3页：新增统一入口、夜间流量异常处置和分角色价值三页，原稿逐页比对一致。',
  '2. 漏损评测台优化：完成结果对比和过程评测改造，22题答案已回填确认表。',
  '3. 漏损智能体逆向：确认工程结构、主文档和密钥来源，代码已推送 CodeUp。',
  '- 不合格：完成 P0 标注和 P1 回放器，P2、P3 未开始。',
  '- 合格：漏损智能体：人工判定后的归因标注已能即时生效，历史结果可以回放核对；后两期（判定规则第二版与切换）尚未开始。',
  '- 不合格：产出：无交付物。',
  '- 合格：产出：已发布的看板分享链接，以及嵌入操作与交付物清单。',
  '14. “问题与建议”放在最后，严格按 Agent 协作复盘统一规范汇总有记录的协作问题，保留来源日期，不从日报中的旧建议推断已执行或已改善。',
  '15. 列表数量按材料多少调整，不凑条数。全文以 1400 字以内为目标，必要信息必须说完整。不要写一级标题，不要加总结段，不用表格或装饰符号。',
  '16. 严格区分完成度：只有记录明确说“已完成/已验证/已上线”才写完成；只做了讨论、梳理、方案或文档的，写“完成初步梳理/形成方案，尚未实施”；只做了思考、没有动手的，写“仅做了初步思考，尚未开展”。不得把“讨论出两条主线”写成“已明确两条主线”。',
  '17. 不写没有信息增量的句子：“分享链接可被他人打开”“文件已保存”“已发给我”这类话不写；写清做了什么、交付了什么、验证了什么。重点句要让人看出对象、动作和结果，不能只写“已接入/已发布/已更新”。',
  '18. 未完成和不确定只保留真正影响交付或判断的 1–2 条，合并写；不要把“记录里没看到测试”“尚未确认”逐条铺开。用户批注说已经完成或已经测过的，按完成写，不再写成待验证。',
  '19. 探索性工作写“初步梳理/形成方案”，不要写成“已明确/已落地/已开展”；但也不要用“可能/似乎/尚未确认”堆砌。领导要看到做成了什么，也要能分清哪些只是探索。',
  '20. 只是初步梳理的项目，“本周重点”只写梳理/方案结果，不写“尚未开展工作”这类否定句；否定状态放到项目进展的“当前状态”。',
  '21. 项目下按具体事情拆分 1–4 条，一条只写一件事：先写不超过 12 字的短标题，冒号后用一个长句写清做了什么、结果或产出、当前状态；不要把一件事的多个子步骤拆成多条，也不要把多件事塞进一条。',
  '22. 项目标题冒号后写短总结，用关键词，不超过 20 字；短总结不单独占一行。具体事情用 1. 2. 编号。',
  '23. 每条详情用一句完整的话，40–100 字为宜，可以用逗号、分号连接，但不要拆成多个句号；短标题只起分类作用。本条优先于通用“单句不超过 40 字”的建议。',
  '24. 项目标题冒号后的短总结只列关键词，不写完整句子，也不写“核心能力已有可用功能”这类空泛评价。',
  '25. 后一天的完成记录可以覆盖前一天的待确认：如果后续日报已确认做完或测过，不要再保留旧的“是否生效/尚未验证”。',
  '26. 代码推送、仓库初始化这类动作归入对应的逆向复刻条目，不单独放进“其他事项”。',
].join('\n')

// 只写给周报/月报的批注规则；没有当前稿批注时不追加，避免污染普通生成。
const SPAN_ANNOTATION_RULES = [
  '',
  '用户批注处理规则：',
  '1. 输入可能附带“用户对上一版报告的批注”。这是修改要求，不是正文素材；批注指出的事实、项目归属和措辞优先于日报原文。',
  '2. 批注指出两个小节重复、或实际是同一个项目时，必须合并成一节，不得保留平行的两个小节；同一项目在“本周重点”里也只保留一条。',
  '3. 批注指出“没开展工作、只是初步梳理/思考”时，降低完成度表述，写“初步梳理/形成方案，尚未实施”，不得写成“已明确/已落地/已开展”；产出写“讨论稿/初步方案”，不写“已更新”。',
  '4. 批注说已经完成、已经测过、或“别写那么多未完成/不确定”时，按完成写，删除旧的待验证/未开始表述，只保留真正影响交付的 1 条风险，不再逐条列待确认。',
  '5. 批注是疑问（为什么、是不是、算不算）时，不要编造答案；需要确认的放进“待确认与疑问”，用一句话回应批注关心的点。',
  '6. 批注说某句没有信息量或看不懂时，删除或改写成具体结果；批注说某段其实是另一个项目时，按批注的项目名和重点重写整节，旧段落的看板、分享链接、嵌入、作品 ID、分析链接等细节全部删掉。不要照抄批注，不要在正文提“批注”二字。',
  '7. 批注改写项目归属后，该项目节和下周计划只围绕批注里的重点；旧项目的嵌入、链接、作品 ID 不要保留，也不要在下周计划里继续推进旧项目的事。',
].join('\n')

const MONTHLY_SYSTEM = [
  '你是一名严谨的工作助理。用户会给你这个月每天的日报，请汇总成一份可以直接交给上级看的月报。领导只关心这个月做成了什么、项目到了什么程度、还剩什么风险和下个月接什么。',
  '',
  '要求：',
  '1. 按项目组织，不按天、不按周罗列。同一项目跨周合并，写最终结果和当前状态。',
  '2. 每个项目一个三级标题。项目名只能用日报里出现过的业务名称（客户、系统、产品或交付物名），不能把英文目录名、模块名或内部代号当项目名；归不进任何业务对象的琐事放“其他事项”，重要但归属不明的放“待确认与疑问”。',
  '3. 项目按重要度排序：投入最大、对交付影响最大的在前；只花半小时左右的过程性操作合并进对应项目的一句，不单独成节。',
  '4. 内部代号必须让外行看懂。P0、P1、批次号、函数名、配置项先写中文含义，再用括号补代号；解释不清的不写。',
  '5. 进度不用“3/6”这类内部计数，写“已完成”“部分完成，还剩几项”“未开始”，并说清剩下什么、卡在谁那里。',
  '6. “本月重点”只写已完成或已验证的、对领导有意义的结果，每条带项目名，一条只写一个结果；配置、迁入、拷贝这类过程性内容不进重点。没做的检查、没验证的效果、待取的编号、待填的材料不放进重点，也不写成自曝式的自我检查，统一进“待确认与疑问”。记录无法确认的判断不进正文。',
  '7. 产出写本月新增或交付的部分，不写总量；只写最关键的 1–2 项，没有写“无交付物”。',
  '8. 核心项目没做完时，必须写清当前状态和剩余部分；日报没说明原因的，在“待确认与疑问”里直接问原因。',
  '9. “下月计划”按项目写，2–4 条，每条写清做什么、为什么、依赖谁或什么；没结束的核心项目必须出现；已表示不做的不要写，只是核对或重跑、看不出必要性的放到“待确认与疑问”。',
  '10. “待确认与疑问”是留给用户自己的疑问区，不重复项目进展里的当前状态；每条先用疑问句点明要确认什么，再补依据哪天的记录，数据缺口也写在这里。没有真疑问写“无”。',
  '11. 只写有依据的内容，不推测、不编造。',
  '12. 结构固定如下，层级不要打乱，每段之间空一行：',
  '## 本月重点',
  '（3–5 条无序列表，每条一句，带项目名）',
  '## 项目进展',
  '### 项目名：短总结（关键词，不超过 20 字）',
  '1. 具体事情：用一个长句写清做了什么、结果或产出、当前状态。',
  '2. 具体事情：……',
  '（项目标题不编号；短总结放在标题冒号后，不单独占一行；每个项目 1–4 条，一条只写一件事；按投入从大到小排序）',
  '### 其他事项',
  '- ……（没有就不写这一节）',
  '## 下月计划',
  '（无序列表，2–4 条）',
  '## 待确认与疑问',
  '（无序列表，0–4 条，没有写“无”）',
  '## 问题与建议',
  '（复盘本月使用 Agent 的问题与改进方法）',
  '13. 最后一节严格按 Agent 协作复盘统一规范汇总有记录的协作问题，优先选择跨天重复或影响明显的事项，保留来源日期；改善与解决状态须有后续记录支持。',
  '14. 列表数量按材料多少调整，不凑条数。全文以 1200 字以内为目标，必要信息必须说完整。不要写一级标题，不要加总结段，不用表格或装饰符号。',
  '15. 项目下按具体事情拆成 1–4 条：先写不超过 12 字的短标题，冒号后用一个长句写清做了什么、结果或产出、当前状态；一条只写一件事，不要把子步骤拆成多条。',
  '16. 项目标题冒号后写短总结，用关键词，不超过 20 字；短总结不单独占一行。具体事情用 1. 2. 编号。每条详情 40–100 字，优先于通用“单句不超过 40 字”的建议。',
].join('\n')

const STUDY_DAILY_SYSTEM = [
  '你是一名严谨的学习助理。用户会把 AI 助手当天在学习上的记录（已按主题分组、去掉原始对话噪声）交给你，请整理成一份学习日报。',
  '',
  '要求：',
  '1. 按主题分组写，不要按会话或轮次罗列；同一主题的多次来回合并到该主题，主题下再按具体内容编号。',
  '2. 每条说清“学了什么、理解到什么程度、有什么产出（笔记、代码、提问）”；先写结果，再用一个完整长句补充说明。',
  '3. 只写记录里有依据的内容，不推测、不编造；没弄懂的地方要如实写出来。',
  '4. 结构固定为下面四个二级标题，没有内容的小节写“无”：',
  '## 今天学了什么',
  '### 主题：短总结（关键词，不超过 20 字）',
  '1. 学习内容：一个长句写清学了什么、理解到什么程度。',
  '2. ……',
  '## 理解与产出',
  '### 主题：短总结',
  '1. 理解：一个长句写清理解程度。',
  '2. 产出：一个长句写清笔记、代码或提问等产出。',
  '## 还没弄懂',
  '- ……',
  '## 建议',
  '5. “今天学了什么”按实际主题数量写，不凑条数。每个主题 1–4 条；标题冒号后写不超过 20 字的关键词短总结，不单独占一行。',
  '6. “还没弄懂”只写记录里真实存在的卡点；没有就写“无”。',
  '7. 最后的“建议”严格按 Agent 协作复盘统一规范检查五个维度，只复盘当天有证据的协作问题；知识卡点留在“还没弄懂”，不为凑建议推荐工具、skills 或学习资料。',
  '8. 全文以 900 字以内为目标，必要信息必须说完整。不要写一级标题，不要加总结段。',
  '9. 项目/主题标题不编号；具体事情用 1. 2. 编号。每条先写不超过 12 字的短标题，冒号后用一个 40–100 字的长句；一条只写一件事。本条优先于通用“单句不超过 40 字”的建议。',
].join('\n')

const STUDY_WEEKLY_SYSTEM = [
  '你是一名严谨的学习助理。用户会给你这一周每天的学习日报，请汇总成一份学习周报，让人看明白这周学了什么、掌握到什么程度、哪里还卡着。',
  '',
  '要求：',
  '1. 按主题组织，不按天罗列；同一主题跨天合并。',
  '2. 每个主题单独起三级标题：### 主题：短总结（关键词，不超过 20 字）；主题下用 1. 2. 编号写掌握情况和产出，各用一句完整的长句。',
  '3. 只写日报里有依据的内容，不推测、不编造。',
  '4. “下周计划”只能来自还没弄懂或明确要继续学的部分；没有依据写“暂无明确计划”。',
  '5. 结构固定如下，每段之间空一行：',
  '## 本周学习重点',
  '（3–5 条无序列表）',
  '## 掌握情况',
  '### 主题：短总结',
  '1. 掌握：一个长句写清掌握到什么程度、还差什么。',
  '2. 产出：一个长句写清笔记、代码、练习等产出。',
  '## 待巩固',
  '（无序列表）',
  '## 下周计划',
  '（无序列表）',
  '## 建议',
  '6. 最后的“建议”严格按 Agent 协作复盘统一规范汇总有记录的协作问题，保留来源日期；学习卡点留在“待巩固”，学习安排放在“下周计划”，不将旧建议当作已完成的练习。',
  '7. 全文以 900 字以内为目标，必要信息必须说完整。章节之间空一行，只用二三级标题、编号条目和简短列表，不用表格或装饰符号。不要写一级标题。',
  '8. 主题标题不编号；具体内容用 1. 2. 编号。每条先写不超过 12 字的短标题，冒号后用一个 40–100 字的长句；一条只写一件事。本条优先于通用“单句不超过 40 字”的建议。',
].join('\n')

const STUDY_MONTHLY_SYSTEM = [
  '你是一名严谨的学习助理。用户会给你这个月每天的学习日报，请汇总成一份学习月报。',
  '',
  '要求：',
  '1. 按主题组织，不按天罗列；同一主题跨周合并。',
  '2. 每个主题单独起三级标题：### 主题：短总结（关键词，不超过 20 字）；主题下用 1. 2. 编号写掌握情况和产出，各用一句完整的长句。',
  '3. 只写有依据的内容，不推测、不编造。',
  '4. 结构固定如下，每段之间空一行：',
  '## 本月学习重点',
  '（3–5 条无序列表）',
  '## 掌握情况',
  '### 主题：短总结',
  '1. 掌握：一个长句写清掌握到什么程度、还差什么。',
  '2. 产出：一个长句写清笔记、代码、练习等产出。',
  '## 待巩固',
  '（无序列表）',
  '## 下月计划',
  '（无序列表）',
  '## 建议',
  '5. 下月计划只来自未掌握或明确要继续学习的主题，没有依据写“暂无明确计划”。最后的“建议”严格按 Agent 协作复盘统一规范汇总有记录的协作问题，保留来源日期；学习卡点留在“待巩固”，不把旧建议当作已执行的练习。',
  '6. 全文以 1000 字以内为目标，必要信息必须说完整。章节之间空一行，只用二三级标题、编号条目和简短列表，不用表格或装饰符号。不要写一级标题。',
  '7. 主题标题不编号；具体内容用 1. 2. 编号。每条先写不超过 12 字的短标题，冒号后用一个 40–100 字的长句；一条只写一件事。本条优先于通用“单句不超过 40 字”的建议。',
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

/** 当前可用的 skills 清单，供日报的“建议”引用；拿不到就返回空数组。 */
async function listSkills(rt) {
  try {
    const service = typeof rt.ctx.get === 'function' ? rt.ctx.get('skills') : undefined
    if (!service || typeof service.list !== 'function') return []
    const list = await service.list({})
    return (Array.isArray(list) ? list : [])
      .slice(0, 60)
      .map((item) => ({
        name: String((item && item.name) || ''),
        description: String((item && (item.description || item.whenToUse)) || '').replace(/\s+/g, ' ').slice(0, 120),
      }))
      .filter((item) => item.name)
  } catch (_error) {
    return []
  }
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

/** 从一份日报里取某个小节，取不到返回空。 */
function extractSection(text, names) {
  const lines = String(text || '').split(/\r?\n/)
  let started = false
  const out = []
  for (const line of lines) {
    const heading = /^##\s+(.*)$/.exec(line)
    if (heading) {
      if (started) break
      started = names.some((name) => heading[1].trim().startsWith(name))
      continue
    }
    if (started) out.push(line)
  }
  return out.join('\n').trim()
}

/** 把一天的会话压成模型能读的摘要，保留请求、结论、产物，去掉原始对话。 */
function buildDailyDigest(sessions, range, meta, skills) {
  const lines = []
  const totals = meta.stats || {}
  lines.push(`日期：${shortLabelOf('daily', dayOf(range.start), range).text}（${weekdayOf(range.start)}）`)
  lines.push(`会话 ${totals.sessions || 0} 个，轮次 ${totals.turns || 0}，工具调用 ${totals.toolCalls || 0}，报错 ${totals.errors || 0}`)
  for (const session of sessions) {
    lines.push('')
    lines.push(`[任务] ${clip(session.title || session.id, 40)}（${SOURCE_LABEL[session.source] || session.source}，${session.stats.turns} 轮）`)
    let shown = 0
    for (const turn of session.turns) {
      if (!turn.requests.length) continue
      if (shown >= 24) {
        lines.push(`- 另有 ${session.turns.filter((item) => item.requests.length).length - shown} 轮略`)
        break
      }
      shown += 1
      const request = clip(turn.requests[0].text, 110)
      const result = turn.results.length > 0 ? clip(turn.results[turn.results.length - 1].text, 170) : ''
      const files = productsOf([turn]).slice(0, 3).map((item) => baseName(item.path))
      const kind = turn.endKind === 'completed' ? '' : turn.endKind === null ? '〔未完成〕' : '〔' + turn.endKind + '〕'
      lines.push(`- ${clockOf(turn.startedAt)} ${kind}${request}${result ? ' → ' + result : ''}${files.length > 0 ? '〔产物 ' + files.join('、') + '〕' : ''}`)
    }
  }
  const problems = sessions.flatMap((session) => session.turns.flatMap((turn) => turn.errors.map((error) => ({ session, error }))))
  if (problems.length > 0) {
    lines.push('', '[工具报错]')
    for (const item of problems.slice(0, 12)) {
      lines.push(`- ${item.error.tool}：${clip(item.error.message, 110)}`)
    }
  }
  if (Array.isArray(skills) && skills.length > 0) {
    lines.push('', '[已安装 skills]（本机已装的清单；建议里推荐未安装的能力时写明“需安装”）')
    for (const skill of skills.slice(0, 40)) {
      lines.push(`- ${skill.name}：${clip(skill.description, 90)}`)
    }
  }
  return lines.join('\n')
}

/** 读一段时间内的日报，缺的记下来。 */
async function readDailyReports(cfg, scope, range) {
  const items = []
  const missing = []
  for (let at = range.start; at < range.end; at += DAY) {
    const day = dayOf(at)
    const dir = reportDir(cfg.outputs[0], scope, 'daily', day)
    const drafts = await listDrafts(dir)
    if (drafts.length === 0) {
      missing.push(day)
      continue
    }
    const saved = await loadJson(join(dir, 'current.json'), null)
    const name = saved && drafts.some((item) => item.name === saved.current) ? saved.current : drafts[0].name
    const text = await readFile(join(dir, name), 'utf8').catch(() => null)
    if (!text) {
      missing.push(day)
      continue
    }
    const meta = await loadJson(join(dir, 'meta.json'), null)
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

/** 去掉模型在正文前自己加的“周期：……”“说明：……”这类复述行。 */
function cleanModelText(text) {
  const lines = String(text || '').split(/\r?\n/)
  while (lines.length > 0 && (/^\s*$/.test(lines[0]) || /^(周期|日期|范围|说明)[:：]/.test(lines[0]))) lines.shift()
  return lines.join('\n').trim()
}

/** 统一章节、项目标题与列表；保持代码块内的原始内容。 */
function normalizeMarkdown(text) {
  const chapters = new Set(['今天做了什么', '未完成事项', '问题与建议', '进行中', '问题与不足', '问题与阻塞', '本周重点', '本月重点', '进展与产出', '项目进展', '下周计划', '下月计划', '风险与待确认', '待确认与疑问', '今天学了什么', '理解与产出', '还没弄懂', '建议', '本周学习重点', '本月学习重点', '掌握情况', '待巩固'])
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

/** 把当前稿批注压成给模型的修改意见；去掉用户占位用的 xxxx。 */
function annotationInput(items) {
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
    lines.push(quote ? `- 原句：${clip(quote, 160)}` : '- 针对：整篇')
    lines.push(`  意见：${clip(note, 600)}`)
  }
  return lines.join('\n')
}

function buildSpanInput(period, range, dailies, missing, cap, annotations) {
  const lines = []
  lines.push(`周期：${shortLabelOf(period, periodKey(period, range.start), range).text}`)
  lines.push(`已生成日报 ${dailies.length} 天：${dailies.map((item) => item.day.slice(5)).join('、') || '无'}`)
  if (missing.length > 0) lines.push(`缺 ${missing.length} 天日报：${missing.map((day) => day.slice(5)).join('、')}`)
  if (annotations) {
    lines.push('', '=== 用户对上一版报告的批注（修改要求，优先于日报） ===')
    lines.push(annotations)
  }
  for (const item of dailies) {
    lines.push('', `=== ${item.day} ${weekdayOf(dayStart(item.day))} ===`)
    // 每节独立保留摘要 避免正文开头耗尽预算后丢掉末尾的问题与建议
    lines.push(summarizeDailySections(item.text, cap))
  }
  return lines.join('\n')
}

function summarizeDailySections(text, cap) {
  const body = stripDailyHeading(text).replace(/\n{2,}/g, '\n').trim()
  if (body.length <= cap) return body
  const sections = body.split(/(?=^##\s)/m).filter((part) => part.trim())
  if (sections.length <= 1) return clip(body, cap)
  const budget = Math.max(1, Math.floor((cap - sections.length + 1) / sections.length))
  return sections.map((section) => {
    const value = section.trim()
    if (value.length <= budget) return value
    // 章节超预算时按 ### 任务再分一次 保证周报能看到当天的全部任务标题
    const head = /^##\s.*$/m.exec(value)?.[0] || ''
    const rest = value.slice(head.length)
    const parts = rest.split(/(?=^###\s)/m).filter((part) => part.trim())
    if (parts.length <= 1) return value.slice(0, budget - 1) + '…'
    const inner = Math.max(1, Math.floor((budget - head.length - parts.length) / parts.length))
    return [head, ...parts.map((part) => {
      const block = part.trim()
      return block.length <= inner ? block : block.slice(0, inner - 1) + '…'
    })].join('\n')
  }).join('\n')
}

function aggregateDailies(dailies) {
  const stats = { sessions: 0, turns: 0, completed: 0, aborted: 0, errored: 0, running: 0, toolCalls: 0, errors: 0 }
  const counts = { dsh: 0, codex: 0, claude: 0, workbuddy: 0 }
  for (const item of dailies) {
    const own = item.meta && item.meta.stats
    if (own) for (const name of Object.keys(stats)) stats[name] += Number(own[name] || 0)
    const ownCounts = item.meta && item.meta.counts
    if (ownCounts) for (const name of Object.keys(counts)) counts[name] += Number(ownCounts[name] || 0)
  }
  return { stats, counts }
}

function headerOf(scope, period, key, range, meta, detail) {
  const kind = scope === 'study' ? '学习' : '工作'
  const title = period === 'daily'
    ? shortLabelOf('daily', key, range).text + ' ' + weekdayOf(range.start) + ' ' + kind + '日报'
    : shortLabelOf(period, key, range).text + ' ' + kind + (period === 'weekly' ? '周报' : '月报')
  const issues = meta.sourceErrors || []
  const warning = issues.length ? '> 数据可能不完整：' + issues.map(item => clip(item.message, 180)).join('；') : ''
  return [`# ${title}`, '', `> ${detail}`, ...(warning ? [warning] : []), '', ''].join('\n')
}

function emptyDailySections(scope) {
  if (scope === 'study') {
    return ['## 今天学了什么', '', '无。项目内没有会话记录。', '', '## 理解与产出', '', '无。', '', '## 还没弄懂', '', '无。', '', '## 建议', '', '记录不足以判断 Agent 使用中的具体问题。', ''].join('\n')
  }
  return ['## 今天做了什么', '', '无。项目内没有会话记录。', '', '## 未完成事项', '', '无。', '', '## 问题与建议', '', '记录不足以判断 Agent 使用中的具体问题。', ''].join('\n')
}

async function composeDaily(rt, scope, key, range, sessions, meta) {
  const counts = meta.counts || {}
  const parts = ['dsh', 'codex', 'claude', 'workbuddy'].filter((name) => counts[name]).map((name) => SOURCE_LABEL[name] + ' ' + counts[name] + ' 个会话')
  const stats = meta.stats || {}
  const projectText = Array.isArray(meta.projectScope) && meta.projectScope.length > 0
    ? '（工作目录：' + [...new Set(meta.projectScope)].join('、') + '）'
    : '（未限定目录，全部会话）'
  const excluded = meta.excludedSessions > 0 ? '；另有 ' + meta.excludedSessions + ' 个会话不在项目内，已排除' : ''
  const coverage = '依据 ' + (parts.join('、') || '无来源') + projectText + '，' + (stats.turns || 0) + ' 轮 / ' + (stats.toolCalls || 0) + ' 次工具调用' + excluded
  if (sessions.length === 0) {
    // 项目内没会话就不必花一次模型调用，直接写一份"今天没有"的稿子。
    meta.model = { skipped: true, reason: 'no-session' }
    return headerOf(scope, 'daily', key, range, meta, coverage) + emptyDailySections(scope) + '\n'
  }
  const skills = await listSkills(rt)
  const digest = buildDailyDigest(sessions, range, meta, skills)
  const system = (scope === 'study' ? STUDY_DAILY_SYSTEM : DAILY_SYSTEM) + AGENT_REVIEW_RULES + REPORT_WRITING_RULES + REPORT_OUTLINE_RULES
  meta.promptHash = sha256(system).slice(0, 8)
  try {
    const out = await callModelWithRetry(rt, system, digest, 3200)
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
    return headerOf(scope, 'daily', key, range, meta, coverage + '；由 ' + out.model + ' 整理') + normalizeMarkdown(cleanModelText(out.text)) + '\n'
  } catch (error) {
    meta.model = { fallback: true, error: String((error && error.message) || error).slice(0, 160) }
    return renderDaily('daily', key, sessions, meta)
  }
}

async function composeSpan(rt, cfg, scope, period, key, range, meta) {
  const { items, missing } = await readDailyReports(cfg, scope, range)
  meta.dailies = { used: items.map((item) => item.day), missing }
  if (items.length === 0) return { error: 'no-daily' }

  const totals = aggregateDailies(items)
  meta.stats = totals.stats
  meta.counts = totals.counts
  const missingText = missing.length === 0
    ? ''
    : missing.length <= 6
      ? '（缺 ' + missing.map((day) => day.slice(5)).join('、') + '）'
      : '（缺 ' + missing.length + ' 天）'
  const covered = '依据 ' + items.length + ' 天日报' + missingText
  const cap = period === 'weekly' ? 1800 : 700
  const notes = await spanAnnotations(cfg, scope, period, key)
  const input = buildSpanInput(period, range, items, missing, cap, notes.text)
  const system = (scope === 'study'
    ? (period === 'weekly' ? STUDY_WEEKLY_SYSTEM : STUDY_MONTHLY_SYSTEM)
    : (period === 'weekly' ? WEEKLY_SYSTEM : MONTHLY_SYSTEM)) + AGENT_REVIEW_RULES + REPORT_WRITING_RULES + REPORT_OUTLINE_RULES + (notes.text ? SPAN_ANNOTATION_RULES : '')
  meta.promptHash = sha256(system).slice(0, 8)
  if (notes.count) meta.annotations = { used: notes.count }

  try {
    const out = await callModelWithRetry(rt, system, input, period === 'weekly' ? 4800 : 5600)
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
    return { text: headerOf(scope, period, key, range, meta, covered + '；由 ' + out.model + ' 汇总') + normalizeMarkdown(cleanModelText(out.text)) + '\n' }
  } catch (error) {
    const message = String((error && error.message) || error)
    const finish = error && error.finish ? ' finish=' + JSON.stringify(error.finish).slice(0, 160) : ''
    meta.model = { fallback: true, error: (message + finish).slice(0, 240) }
    const lines = [headerOf(scope, period, key, range, meta, covered + '；模型不可用，按日报要点归档')]
    for (const item of items) {
      const body = extractSection(item.text, ['今天做了什么', '今天学了什么', '完成事项']) || stripDailyHeading(item.text).trim()
      const bullets = body.split(/\r?\n/).filter((line) => /^\s*[-*\d]/.test(line)).slice(0, 8).join('\n')
      lines.push(`## ${item.day} ${weekdayOf(dayStart(item.day))}`, '', bullets || clip(body, 300), '')
    }
    return { text: lines.join('\n') + '\n' }
  }
}

async function generate(rt, cfg, scope, period, key, trigger) {
  if (period === 'daily' && !cfg.projects.some((item) => item.scope === scope)) {
    return { ok: false, error: 'no-project', message: '请先添加' + (scope === 'study' ? '学习' : '工作') + '项目文件夹，再生成日报。' }
  }
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output', message: '请先设置报告保存位置。' }
  if (period === 'daily' && cfg.sources.filter((source) => source.enabled).length === 0) return { ok: false, error: 'no-source', message: '请先添加会话来源。' }
  const startedAt = Date.now()
  const range = periodRange(period, key)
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
    runId: `report-${scope}-${period}-${key}-${Math.random().toString(16).slice(2, 6)}`,
    scope,
    period,
    key,
    plugin: 'daily-report',
    version: VERSION,
    trigger: trigger || 'manual',
    generatedAt: new Date().toISOString(),
    timeZone: TZ,
    range: { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() },
    counts: collected.report.counts,
    files: collected.report.files,
    unreadable: collected.report.unreadable,
    sourceErrors: collected.report.errors,
    syncDevices: collected.report.devices || [],
    projectScope: [...new Set((cfg.projects || []).filter((item) => item.scope === scope).map((item) => item.name))],
    projects: collected.report.projects,
    excludedSessions: collected.report.excluded,
    stats,
  }

  let text
  if (period === 'daily') {
    text = await composeDaily(rt, scope, key, range, sessions, meta)
  } else {
    const composed = await composeSpan(rt, cfg, scope, period, key, range, meta)
    if (composed.error) {
      return { ok: false, error: composed.error, message: '这几天还没有' + (scope === 'study' ? '学习' : '工作') + '日报，先生成日报再汇总。' }
    }
    text = composed.text
  }
  meta.durationMs = Date.now() - startedAt

  const name = await writeReport(cfg, scope, period, key, text, meta)

  await mkdir(join(rt.dataRoot, 'logs', 'report'), { recursive: true })
  await writeFile(
    join(rt.dataRoot, 'logs', 'report', `${scope}-${period}-${key}.jsonl`),
    JSON.stringify({ at: new Date().toISOString(), trigger: meta.trigger, name, stats: meta.stats, durationMs: meta.durationMs, model: meta.model }) + '\n',
    { encoding: 'utf8', flag: 'a' },
  )

  return { ok: true, scope, period, key, name, text, meta }
}

async function saveDraft(cfg, scope, period, key, text) {
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output' }
  const dir = reportDir(cfg.outputs[0], scope, period, key)
  await mkdir(dir, { recursive: true })
  const existing = await readdir(dir).catch(() => [])
  let index = 1
  while (existing.includes(`edit-${index}.md`)) index += 1
  const name = `edit-${index}.md`
  for (const root of cfg.outputs) {
    const target = reportDir(root, scope, period, key)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, name), text, 'utf8')
    await saveJson(join(target, 'current.json'), { current: name, kind: 'edit', updatedAt: new Date().toISOString() })
  }
  return { ok: true, name }
}

async function finalize(cfg, scope, period, key) {
  if (cfg.outputs.length === 0) return { ok: false, error: 'no-output' }
  const dir = reportDir(cfg.outputs[0], scope, period, key)
  const saved = await loadJson(join(dir, 'current.json'), null)
  if (!saved || !saved.current) return { ok: false, error: 'nothing-to-finalize' }
  const text = await readFile(join(dir, saved.current), 'utf8').catch(() => null)
  if (text === null) return { ok: false, error: 'missing-source' }
  const at = new Date().toISOString()
  for (const root of cfg.outputs) {
    const target = reportDir(root, scope, period, key)
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'final.md'), text, 'utf8')
    const meta = (await loadJson(join(target, 'meta.json'), {})) || {}
    meta.final = { at, from: saved.current }
    await saveJson(join(target, 'meta.json'), meta)
    await saveJson(join(target, 'current.json'), { current: 'final.md', kind: 'final', updatedAt: at })
  }
  return { ok: true, name: 'final.md', at }
}

/* -------------------------------- 定时 -------------------------------- */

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
        if (!drafts.some(item => item.name === 'draft.md')) return false
        const meta = await loadJson(join(dir, 'meta.json'), {})
        const text = await readFile(join(dir, 'draft.md'), 'utf8').catch(() => null)
        // 草稿被人改过才跳过；没人动过就让定时任务刷新成最新一天的内容。
        if (!meta.draftSha256 || text === null) return true
        return sha256(text) !== meta.draftSha256
      },
      generate: ({ scope, period, key }) => generate(rt, cfg, scope, period, key, 'schedule'),
      persist: (nextState) => saveJson(stateFile(), nextState),
    })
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
  return value === 'study' ? 'study' : 'work'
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
    maxSessions: Number.isFinite(config.maxSessions) ? Number(config.maxSessions) : MAX_SESSIONS,
    running: false,
  }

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
          const period = pickPeriod(url.searchParams.get('period'))
          const key = pickKey(period, url.searchParams.get('key'))
          const cfg = await loadConfig(rt)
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
          const period = pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          const cfg = await loadConfig(rt)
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
      path: '/report/save',
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, {})
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const scope = pickScope(parsed.scope)
          const period = pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          const text = typeof parsed.text === 'string' ? parsed.text : ''
          if (!text.trim()) return send(res, 400, { ok: false, error: 'empty' })
          const cfg = await loadConfig(rt)
          send(res, 200, await saveDraft(cfg, scope, period, key, text))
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
          const period = pickPeriod(parsed.period)
          const key = pickKey(period, parsed.key)
          const cfg = await loadConfig(rt)
          send(res, 200, await finalize(cfg, scope, period, key))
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
            return send(res, 200, { ok: true, sources: cfg.sources, outputs: cfg.outputs, schedule: cfg.schedule, schedules: cfg.schedules })
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method-not-allowed' })
          const body = await readBody(req)
          const parsed = body ? JSON.parse(body) : {}
          const cfg = await updateConfig(rt, parsed)
          if (cfg && cfg.ok === false) return send(res, 400, cfg)
          send(res, 200, { ok: true, sources: cfg.sources, outputs: cfg.outputs, schedule: cfg.schedule, schedules: cfg.schedules })
        } catch (error) {
          send(res, 500, { ok: false, error: String((error && error.message) || error) })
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
            const period = pickPeriod(url.searchParams.get('period'))
            const scope = pickScope(url.searchParams.get('scope'))
            const key = pickKey(period, url.searchParams.get('key'))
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
