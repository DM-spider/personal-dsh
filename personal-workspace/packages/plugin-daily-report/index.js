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
import { createHash } from 'node:crypto'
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

const VERSION = '0.2.1'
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
          if (device.errors?.length || Date.now() - device.scannedThrough > 2 * 3_600_000) report.errors.push({ source: 'sync', message: device.deviceId + ' 采集记录较旧或存在失败，可能有未上传消息' })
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

async function readStatus(rt, cfg, scope, period, key, file) {
  const range = periodRange(period, key)
  const primary = cfg.outputs[0] || null
  const dir = primary ? reportDir(primary, scope, period, key) : null
  const drafts = dir ? await listDrafts(dir) : []
  const saved = dir ? await loadJson(join(dir, 'current.json'), null) : null
  let current = file && drafts.some((item) => item.name === file) ? file : null
  if (!current && saved && drafts.some((item) => item.name === saved.current)) current = saved.current
  if (!current && drafts.length > 0) current = drafts[0].name
  const text = current && dir ? await readFile(join(dir, current), 'utf8').catch(() => null) : null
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

const REPORT_OUTLINE_RULES = '\n统一排版规则：章节只用规定名称的 ## 标题且不编号。项目或主题只用 ### 1. 名称 的形式并在每个章节内从 1 连续编号，不使用四级标题。项目内容用 - 开头的简短列表，不混用圆点、星号或中文序号。仅在表达有先后依赖的操作步骤时使用 1. 2. 数字列表。章节、项目标题和正文之间各空一行，不用加粗文字代替标题，不重复输出报告主标题。'

const DAILY_SYSTEM = [
  '你是一名严谨的工作助理。用户会把 AI 编程助手当天的工作记录（已按任务分组、去掉原始对话噪声）交给你，请整理成一份给人看的工作日报。',
  '',
  '要求：',
  '1. 按事情分组写，不要按会话或轮次罗列；同一件事的多次来回合并成一条。',
  '2. 每条说清“做了什么、结果或产出是什么”，用陈述句，尽量一句话说完。',
  '3. 只写记录里有依据的内容，不推测、不编造、不把计划写成已完成。',
  '4. 文件名、数字、结论照实保留；有产出就写清文件名，过长的路径只留文件名。',
  '5. 结构固定为下面三个二级标题，没有内容的小节写“无”：',
  '## 今天做了什么',
  '## 未完成事项',
  '## 问题与建议',
  '6. “今天做了什么”按任务合并，每项写清采取的行动和已经确认的结果或产出，不在不同小节重复；按实际任务数量写，不凑条数。多个任务用 ### 任务名称 分组，每项 1–3 条。',
  '7. “未完成事项”只写仍在推进或被阻塞的工作，说明当前状态和下一步需要完成或确认的动作；不把待验证写成已完成。',
  '8. 最后的“问题与建议”复盘当天使用 AG（AI Agent）协作的情况，围绕需求表达、上下文提供、任务拆分、工具选择、结果验收等有记录依据的方面写 1–3 条。每条在同一段写清具体问题、造成的影响和下一次可执行的改法，不拆成两份重复列表。工具自身故障不能直接归咎于用户。',
  '9. 建议不能冒充已发生的事实或已确定的计划，不凭空判断用户能力，不写泛泛的提高效率或加强学习；证据不足时写“记录不足以判断 AG 使用中的具体问题”。确有帮助时才推荐工具或 skills，不要求凑类别；已安装的能力只能依据输入清单确认，未知安装状态须注明未确认。',
  '10. 全文 900 字以内。只用二级章节标题、三级任务标题和简短无序列表，章节之间空一行，不用表格或装饰符号。不要写一级标题，不要加总结段。',
].join('\n')

const WEEKLY_SYSTEM = [
  '你是一名严谨的工作助理。用户会给你这一周每天的工作日报，请汇总成一份周报，让没参与的人看明白这周做了什么、结果如何、下周接什么。',
  '',
  '要求：',
  '1. 按事情组织，不按天罗列；同一件事跨天合并，写清进展和最终结果。',
  '2. 每件事单独起一个三级标题，进展和产出各占一行，不要挤成一段。',
  '3. 产出只写最关键的 1–2 项（核心文件、关键结论或数字），不要罗列全部文件；确实没有产出就写“无交付物”。',
  '4. “下周计划”只能来自日报里没做完、或明确还要继续验证的事；没有依据就写“暂无明确计划”，不要发明新方向。',
  '5. 只写日报里有依据的内容，不推测、不编造。',
  '6. 结构固定如下，层级不要打乱，每段之间空一行：',
  '## 本周重点',
  '（3–5 条无序列表，每条一句话）',
  '## 进展与产出',
  '### 事项名称',
  '- 进展：……',
  '- 产出：……（只写核心的一两项）',
  '（每件事一节，按重要度排序）',
  '## 下周计划',
  '（无序列表，2–4 条）',
  '## 问题与建议',
  '（复盘本周使用 AG 的问题与改进方法）',
  '7. “问题与建议”放在最后，依据日报中有记录的 AG 协作问题写 1–3 条，每条写清问题、影响和下次可执行的改法；同类问题合并，跨天重复才可称为反复出现，已解决的问题应注明状态。不能把某天的建议当作之后已经执行的事实，不虚构用户能力或工具安装状态；没有依据写“记录不足以判断 AG 使用中的具体问题”。',
  '8. 本周重点只概括结果，进展与产出补充必要证据，避免重复叙述。列表数量按材料多少调整，不凑条数。全文 900 字以内。不要写一级标题，不要加总结段，不用表格或装饰符号。',
].join('\n')

const MONTHLY_SYSTEM = [
  '你是一名严谨的工作助理。用户会给你这个月每天的日报，请汇总成一份月报，让人一眼看出这个月做成了什么、下个月接什么。',
  '',
  '要求：',
  '1. 按事情组织，不按天罗列；同一件事跨周合并，写清最终结果。',
  '2. 每件事单独起一个三级标题，进展和产出各占一行，不要挤成一段；没有产出写“无交付物”。',
  '3. “下月计划”只能来自日报里没做完的事；没有依据写“暂无明确计划”，不要发明新方向。',
  '4. 只写有依据的内容，不推测、不编造；数字和文件名照实。',
  '5. 结构固定如下，层级不要打乱，每段之间空一行：',
  '## 本月重点',
  '（3–5 条无序列表）',
  '## 进展与产出',
  '### 事项名称',
  '- 进展：……',
  '- 产出：……',
  '## 下月计划',
  '（无序列表）',
  '## 问题与建议',
  '（复盘本月使用 AG 的问题与改进方法）',
  '6. 最后一节依据日报复盘 AG 协作方式，优先选择重复出现或影响明显的 1–3 个问题，每条写清问题、影响和可执行的改法；只有多天记录支持时才能判断趋势，已解决的问题注明状态，不把旧建议写成已执行的改进。证据不足写“记录不足以判断 AG 使用中的具体问题”。项目风险与待确认事项写进对应事项或下月计划，不混入协作反馈。',
  '7. 重点概括结果，进展与产出补充证据，不重复凑数。全文 1000 字以内，章节之间空一行，只用二三级标题和简短列表，不用表格或装饰符号。不要写一级标题，不要加总结段。',
].join('\n')

const STUDY_DAILY_SYSTEM = [
  '你是一名严谨的学习助理。用户会把 AI 助手当天在学习上的记录（已按主题分组、去掉原始对话噪声）交给你，请整理成一份学习日报。',
  '',
  '要求：',
  '1. 按主题分组写，不要按会话或轮次罗列；同一主题的多次来回合并成一条。',
  '2. 每条说清“学了什么、理解到什么程度、有什么产出（笔记、代码、提问）”。',
  '3. 只写记录里有依据的内容，不推测、不编造；没弄懂的地方要如实写出来。',
  '4. 结构固定为下面四个二级标题，没有内容的小节写“无”：',
  '## 今天学了什么',
  '## 理解与产出',
  '## 还没弄懂',
  '## 建议',
  '5. “今天学了什么”写 3–8 条，每条不超过 60 字。',
  '6. “还没弄懂”只写记录里真实存在的卡点；没有就写“无”。',
  '7. “建议”针对上面的卡点写 1–3 条，每条不超过 60 字，尽量覆盖：现成的工具、开源项目、教材或资料（不限于已安装，可以是用户还没发现、需要另外获取的，写清名称、用途和“已安装/需安装”；不确定就写检索关键词，不要编造）；可用的 skills（已装的从「已安装 skills」清单选，更合适的未装能力写“需安装：名称”）；具体做法（1–2 步能立刻做的练习或查证）。',
  '8. 全文 900 字以内。不要写一级标题，不要加总结段。',
].join('\n')

const STUDY_WEEKLY_SYSTEM = [
  '你是一名严谨的学习助理。用户会给你这一周每天的学习日报，请汇总成一份学习周报，让人看明白这周学了什么、掌握到什么程度、哪里还卡着。',
  '',
  '要求：',
  '1. 按主题组织，不按天罗列；同一主题跨天合并。',
  '2. 每个主题单独起三级标题，掌握情况和产出各占一行，不要挤成一段。',
  '3. 只写日报里有依据的内容，不推测、不编造。',
  '4. “下周计划”只能来自还没弄懂或明确要继续学的部分；没有依据写“暂无明确计划”。',
  '5. 结构固定如下，每段之间空一行：',
  '## 本周学习重点',
  '（3–5 条无序列表）',
  '## 掌握情况',
  '### 主题名称',
  '- 掌握：……',
  '- 产出：……',
  '## 待巩固',
  '（无序列表）',
  '## 下周计划',
  '（无序列表）',
  '## 建议',
  '6. 最后一节针对日报中真实的学习卡点和 AG 协作问题写 1–3 条具体改法，同类问题合并，明确问题和可执行动作；不要重复下周学习计划，不将旧建议当作已完成的练习，没有依据写“暂无有依据的建议”。',
  '7. 全文 900 字以内，章节之间空一行，只用二三级标题和简短列表，不用表格或装饰符号。不要写一级标题。',
].join('\n')

const STUDY_MONTHLY_SYSTEM = [
  '你是一名严谨的学习助理。用户会给你这个月每天的学习日报，请汇总成一份学习月报。',
  '',
  '要求：',
  '1. 按主题组织，不按天罗列；同一主题跨周合并。',
  '2. 每个主题单独起三级标题，掌握情况和产出各占一行。',
  '3. 只写有依据的内容，不推测、不编造。',
  '4. 结构固定如下，每段之间空一行：',
  '## 本月学习重点',
  '（3–5 条无序列表）',
  '## 掌握情况',
  '### 主题名称',
  '- 掌握：……',
  '- 产出：……',
  '## 待巩固',
  '（无序列表）',
  '## 下月计划',
  '（无序列表）',
  '## 建议',
  '5. 下月计划只来自未掌握或明确要继续学习的主题，没有依据写“暂无明确计划”。最后的建议选 1–3 个有记录的学习或 AG 协作问题，给出具体改法；多天有依据才判断反复出现或掌握趋势，不把旧建议当作已执行的练习，没有依据写“暂无有依据的建议”。',
  '6. 全文 1000 字以内，章节之间空一行，只用二三级标题和简短列表，不用表格或装饰符号。不要写一级标题。',
].join('\n')

async function callModel(rt, system, user, maxTokens) {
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
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const out = await callModel(rt, system, user, budget)
      if (!out.finish || out.finish.kind !== 'max-tokens') return out
      last = out
      budget = Math.round(budget * 2)
    } catch (error) {
      const message = String((error && error.message) || '')
      if (!message.startsWith('llm-empty')) throw error
      budget = Math.round(budget * 2)
    }
  }
  return last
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

/** 统一章节 项目编号与列表 保持代码块内的原始内容 */
function normalizeMarkdown(text) {
  const chapters = new Set(['今天做了什么', '未完成事项', '问题与建议', '进行中', '问题与不足', '问题与阻塞', '本周重点', '本月重点', '进展与产出', '下周计划', '下月计划', '风险与待确认', '今天学了什么', '理解与产出', '还没弄懂', '建议', '本周学习重点', '本月学习重点', '掌握情况', '待巩固'])
  const out = []
  let project = 0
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
      project = 0
    } else if (/^#{2,6}\s+/.test(line.trim())) {
      line = '### ' + (++project) + '. ' + title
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

function buildSpanInput(period, range, dailies, missing, cap) {
  const lines = []
  lines.push(`周期：${shortLabelOf(period, periodKey(period, range.start), range).text}`)
  lines.push(`已生成日报 ${dailies.length} 天：${dailies.map((item) => item.day.slice(5)).join('、') || '无'}`)
  if (missing.length > 0) lines.push(`缺 ${missing.length} 天日报：${missing.map((day) => day.slice(5)).join('、')}`)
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
    return value.length <= budget ? value : value.slice(0, budget - 1) + '…'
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
    return ['## 今天学了什么', '', '无。项目内没有会话记录。', '', '## 理解与产出', '', '无。', '', '## 还没弄懂', '', '无。', '', '## 建议', '', '无。', ''].join('\n')
  }
  return ['## 今天做了什么', '', '无。项目内没有会话记录。', '', '## 未完成事项', '', '无。', '', '## 问题与建议', '', '记录不足以判断 AG 使用中的具体问题。', ''].join('\n')
}

async function composeDaily(rt, scope, key, range, sessions, meta) {
  const counts = meta.counts || {}
  const parts = ['dsh', 'codex', 'claude', 'workbuddy'].filter((name) => counts[name]).map((name) => SOURCE_LABEL[name] + ' ' + counts[name] + ' 个会话')
  const stats = meta.stats || {}
  const projectText = Array.isArray(meta.projectScope) && meta.projectScope.length > 0
    ? '（项目：' + meta.projectScope.join('、') + '）'
    : '（未限定项目，全部会话）'
  const excluded = meta.excludedSessions > 0 ? '；另有 ' + meta.excludedSessions + ' 个会话不在项目内，已排除' : ''
  const coverage = '依据 ' + (parts.join('、') || '无来源') + projectText + '，' + (stats.turns || 0) + ' 轮 / ' + (stats.toolCalls || 0) + ' 次工具调用' + excluded
  if (sessions.length === 0) {
    // 项目内没会话就不必花一次模型调用，直接写一份"今天没有"的稿子。
    meta.model = { skipped: true, reason: 'no-session' }
    return headerOf(scope, 'daily', key, range, meta, coverage) + emptyDailySections(scope) + '\n'
  }
  const skills = await listSkills(rt)
  const digest = buildDailyDigest(sessions, range, meta, skills)
  const system = (scope === 'study' ? STUDY_DAILY_SYSTEM : DAILY_SYSTEM) + REPORT_OUTLINE_RULES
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
  const cap = period === 'weekly' ? 1200 : 500
  const input = buildSpanInput(period, range, items, missing, cap)
  const system = (scope === 'study'
    ? (period === 'weekly' ? STUDY_WEEKLY_SYSTEM : STUDY_MONTHLY_SYSTEM)
    : (period === 'weekly' ? WEEKLY_SYSTEM : MONTHLY_SYSTEM)) + REPORT_OUTLINE_RULES

  try {
    const out = await callModelWithRetry(rt, system, input, period === 'weekly' ? 4000 : 5000)
    meta.model = { provider: out.provider, model: out.model, fallback: false, finish: out.finish && out.finish.kind, usage: out.usage }
    return { text: headerOf(scope, period, key, range, meta, covered + '；由 ' + out.model + ' 汇总') + normalizeMarkdown(cleanModelText(out.text)) + '\n' }
  } catch (error) {
    meta.model = { fallback: true, error: String((error && error.message) || error).slice(0, 160) }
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
    projectScope: (cfg.projects || []).filter((item) => item.scope === scope).map((item) => item.name),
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
        const drafts = cfg.outputs.length ? await listDrafts(reportDir(cfg.outputs[0], scope, period, key)) : []
        return drafts.some(item => item.name === 'draft.md' || item.name === 'final.md')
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
}
