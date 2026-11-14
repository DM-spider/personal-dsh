import { parseCron, nextCronAt } from '../cron.js'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendFile, lstat } from 'node:fs/promises'
import { DEFAULT_WINDOW_DAYS, collectSources, createSessionProjectResolver, detectSourceKind, hash, outsideProjectCode, pathKey, safeName } from './sources.js'
import { atomic, json, readArchive, readDeviceStatus, saveArchive } from './archive-store.js'
import { git, inspectRepo, receive, assertClean, withRepoLock } from './git-store.js'

export const inject = ['webServer', 'sessionQuery']
const ROOT = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CRON = '*/30 * * * *'
const queueKeyOf = (cfg) => pathKey(cfg.repository) + ':' + cfg.deviceId

/** 老的「间隔分钟数」配置迁到 cron。 */
function legacyCron(raw) {
  const minutes = Number(raw && raw.intervalMinutes)
  if (!Number.isFinite(minutes) || minutes < 1) return null
  if (minutes < 60) return '*/' + Math.round(minutes) + ' * * * *'
  return '0 */' + Math.max(1, Math.round(minutes / 60)) + ' * * *'
}

/** 默认设备标识必须落在 validateConfig 的 ASCII 白名单里：中文主机名、空格和点号一律折叠掉。 */
function defaultDeviceId() {
  const seed = hostname() + homedir()
  const ascii = safeName(hostname()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const suffix = hash(seed).slice(0, 6)
  return (ascii ? ascii + '-' + suffix : 'device-' + suffix).slice(0, 64)
}

function defaults() {
  return { version: 1, role: 'collector', deviceId: defaultDeviceId(), windowDays: DEFAULT_WINDOW_DAYS,
    projectRoot: homedir(), categories: null, repository: '', cron: DEFAULT_CRON, enabled: false,
    sources: [
      { kind: 'dsh', path: '', enabled: true },
      { kind: 'codex', path: join(homedir(), '.codex', 'sessions'), enabled: true },
      { kind: 'claude', path: join(homedir(), '.claude', 'projects'), enabled: true },
    ] }
}
export function validateConfig(raw) {
  const cfg = { ...defaults(), ...raw, version: 1 }
  if (!['collector', 'uploader'].includes(cfg.role)) throw new Error('请选择收集端或上传端')
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cfg.deviceId)) throw new Error('设备标识限小写字母、数字、短横线和下划线，最多 64 字符')
  cfg.windowDays = Number(cfg.windowDays)
  if (!Number.isInteger(cfg.windowDays) || cfg.windowDays < 1 || cfg.windowDays > 365) throw new Error('采集范围必须是 1–365 的整数天数')
  if (cfg.categories === null) {
    if (!isAbsolute(cfg.projectRoot || '')) throw new Error('项目根目录必须是绝对地址')
    cfg.projectRoot = resolve(cfg.projectRoot)
  }
  if (cfg.categories !== null) {
    if (!Array.isArray(cfg.categories) || cfg.categories.length > 40) throw new Error('旧采集目录必须为列表，最多 40 项')
    const paths = new Set()
    cfg.categories = cfg.categories.map(item => {
      if (typeof item?.path !== 'string' || !isAbsolute(item.path)) throw new Error('采集目录必须是本机绝对地址')
      const path = resolve(item.path)
      if (paths.has(pathKey(path))) throw new Error('采集目录重复：' + path)
      paths.add(pathKey(path))
      return { path }
    })
  }
  if (cfg.repository && !isAbsolute(cfg.repository)) throw new Error('会话仓库必须是绝对地址')
  cfg.repository = cfg.repository ? resolve(cfg.repository) : ''
  const cronText = String((raw && raw.cron) || '').trim() || legacyCron(raw) || DEFAULT_CRON
  const cron = parseCron(cronText)
  if (!cron) throw new Error('cron 表达式不合法，格式是「分 时 日 月 周」，例如 */30 * * * *')
  cfg.cron = cron.text
  delete cfg.intervalMinutes
  if (!Array.isArray(cfg.sources) || cfg.sources.length > 20) throw new Error('来源配置不合法')
  // Previously disabled sources stay excluded when migrating to an add/remove-only list.
  cfg.sources = cfg.sources.filter(source => source.enabled !== false).map(source => {
    if (!['codex', 'claude', 'workbuddy', 'dsh'].includes(source.kind)) throw new Error('未知 Agent 来源')
    if (source.kind !== 'dsh' && !isAbsolute(source.path || '')) throw new Error('会话输入必须是绝对地址')
    const path = source.kind === 'dsh' ? '' : resolve(source.path)
    if (path && cfg.repository && (pathKey(cfg.repository) === pathKey(path) || pathKey(cfg.repository).startsWith(pathKey(path) + '/') || pathKey(path).startsWith(pathKey(cfg.repository) + '/'))) throw new Error('输入目录和输出仓库不能互相包含')
    return { kind: source.kind, path, enabled: true }
  })
  cfg.enabled = Boolean(cfg.enabled)
  if (cfg.enabled && !cfg.repository) throw new Error('请先设置独立会话仓库地址')
  return cfg
}
export function createRuntime(ctx, stateRoot = join(ROOT, '.session-sync')) {
  return { ctx, stateRoot, busy: false, configBusy: false, nextAt: 0, last: null }
}
async function loadConfig(rt) { return validateConfig(await json(join(rt.stateRoot, 'config.json'), defaults())) }
async function owns(root, file, device) {
  const parts = file.split('/')
  if (file === '.session-archive.json' || file === `.devices/${device}.json`) return true
  if (!['meta.json', 'messages.jsonl'].includes(parts.at(-1))) return false
  if (parts.length === 5) return parts[1] === device && ['codex', 'claude', 'workbuddy', 'dsh'].includes(parts[2])
  if (![3, 4].includes(parts.length) || !/^(codex|claude|workbuddy|dsh)-[a-f0-9]{24}$/.test(parts.at(-2))) return false
  let cursor = root
  for (const part of [...parts.slice(0, -1), 'meta.json']) {
    if (!part || part === '.' || part === '..' || part.includes('\\')) return false
    cursor = join(cursor, part)
    const info = await lstat(cursor).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (!info || info.isSymbolicLink()) return false
  }
  const meta = await json(cursor)
  return meta?.format === 'personal-session-archive/v1' && meta.deviceId === device &&
    parts.at(-2) === meta.source + '-' + hash(meta.sessionId).slice(0, 24)
}
async function recoverOwnChanges(root, device) {
  // A crash or missing Git identity may leave our previous export uncommitted.
  const raw = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (!raw) return
  const rows = raw.split('\0').filter(Boolean)
  const files = []
  for (const row of rows) {
    if (/R|C|D|U/.test(row.slice(0, 2)) || !await owns(root, row.slice(3), device)) throw new Error('仓库有非本设备档案或未解决更改，请先处理')
    files.push(row.slice(3))
  }
  await git(root, ['add', '--', ...files])
  await git(root, ['commit', '-m', `sessions: recover ${device}`])
}
async function assertOwnHistory(root, info, device) {
  const files = (await git(root, ['-c', 'core.quotepath=false', 'log', '--format=', '--name-only', `${info.upstream}..HEAD`])).split('\n').filter(Boolean)
  for (const file of new Set(files)) if (!await owns(root, file, device)) throw new Error('未推送提交包含非本设备档案，请先处理')
}
async function publish(root, info, device) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await git(root, ['fetch', '--no-tags', info.remote])
    await assertOwnHistory(root, info, device)
    // Pending commits are exclusively this device's records; do not rewrite other local work.
    try { await git(root, ['rebase', info.upstream]) } catch (error) {
      await git(root, ['rebase', '--abort']).catch(() => {})
      throw new Error('同步发生冲突，已停止自动处理：' + error.message)
    }
    if (await git(root, ['rev-list', '--count', `${info.upstream}..HEAD`]) === '0') return
    try { await git(root, ['push', info.remote, `HEAD:${info.remoteRef}`]); return } catch (error) {
      if (attempt === 2) throw error
    }
  }
}
async function stageCollection(rt, cfg) {
  const locate = createSessionProjectResolver(cfg)
  const collected = await collectSources(cfg, rt.ctx.sessionQuery, Date.now(), locate)
  const previous = await json(join(rt.stateRoot, 'pending.json'))
  // Scope pending data to both repository and device, so a settings change never sends an old queue elsewhere.
  const key = queueKeyOf(cfg)
  const sessions = new Map()
  const add = (session, location) => {
    if (!location) {
      if (session.events.some(event => event.time >= collected.start && event.time <= collected.end)) collected.warnings.push({
        source: session.source, code: outsideProjectCode(cfg), sessionId: session.sessionId,
      })
      return
    }
    const id = session.id + ':' + pathKey(session.cwd)
    let current = sessions.get(id)
    if (!current) { current = { ...session, events: new Map() }; sessions.set(id, current) }
    current.project = location.project
    delete current.category
    for (const event of session.events) if (event.time >= collected.start && event.time <= collected.end) current.events.set(event.id, event)
  }
  if (previous?.queueKey === key) for (const session of previous.sessions || []) add(session, await locate(session.cwd))
  for (const session of collected.sessions) add(session, session)
  collected.warnings = [...new Map(collected.warnings.map(warning => [warning.source + ':' + warning.sessionId + ':' + warning.code, warning])).values()]
  collected.sessions = [...sessions.values()].map(session => ({ ...session, events: [...session.events.values()].sort((a, b) => a.time - b.time) })).filter(x => x.events.length)
  await atomic(join(rt.stateRoot, 'pending.json'), JSON.stringify({ ...collected, queueKey: key }))
  return collected
}
export async function runOnce(rt, trigger = 'manual') {
  if (rt.busy || rt.configBusy) return { ok: false, error: 'busy', message: '同步或配置正在执行' }
  rt.busy = true
  const startedAt = Date.now()
  let cfg, result
  try {
    cfg = await loadConfig(rt)
    if (!cfg.repository) throw new Error('请先克隆独立会话仓库并填写输出地址')
    // Capture before network access. A failed fetch/push must not prevent local collection.
    const collected = cfg.role === 'uploader' ? await stageCollection(rt, cfg) : null
    result = await withRepoLock(cfg.repository, async info => {
      if (cfg.role === 'uploader') await recoverOwnChanges(cfg.repository, cfg.deviceId)
      await assertClean(cfg.repository, info)
      if (cfg.role === 'collector') {
        await receive(cfg.repository, info)
        const archive = await readDeviceStatus(cfg.repository)
        return { ok: archive.errors.length === 0, role: cfg.role, ...archive }
      }
      // First deliver any previous successful commit whose push failed.
      await publish(cfg.repository, info, cfg.deviceId)
      const saved = await saveArchive(cfg.repository, cfg.deviceId, collected)
      if (saved.changed.length) {
        await git(cfg.repository, ['add', '--', ...saved.changed])
        await git(cfg.repository, ['commit', '-m', `sessions: ${cfg.deviceId} ${new Date().toISOString()}`])
        await publish(cfg.repository, info, cfg.deviceId)
      }
      await atomic(join(rt.stateRoot, 'pending.json'), JSON.stringify({ sessions: [] }))
      return { ok: collected.errors.length === 0, role: cfg.role, ...saved, errors: collected.errors, warnings: collected.warnings,
        message: collected.errors.length ? '已上传可读来源，部分来源采集失败，请检查' : '上传完成' }
    })
  } catch (error) {
    result = { ok: false, error: 'sync-failed', message: error.message }
  }
  result = { ...result, trigger, startedAt, endedAt: Date.now(), durationMs: Date.now() - startedAt }
  rt.last = result
  try {
    await atomic(join(rt.stateRoot, 'last-run.json'), JSON.stringify(result, null, 2))
    await appendFile(join(rt.stateRoot, 'runs.jsonl'), JSON.stringify(result) + '\n')
  } finally { rt.busy = false }
  return result
}

async function status(rt) {
  const config = await loadConfig(rt)
  let repository = null, repositoryError = null
  if (config.repository) try {
    const info = await inspectRepo(config.repository)
    repository = { branch: info.branch, remoteUrl: info.remoteUrl, pendingCommits: Number(await git(config.repository, ['rev-list', '--count', `${info.upstream}..HEAD`])), dirty: Boolean(await git(config.repository, ['status', '--porcelain'])) }
  } catch (error) { repositoryError = error.message }
  const { devices, errors: deviceErrors } = config.repository ? await readDeviceStatus(config.repository) : { devices: [], errors: [] }
  const pending = await json(join(rt.stateRoot, 'pending.json'))
  const pendingMessages = pending?.queueKey === queueKeyOf(config) ? (pending.sessions || []).reduce((count, session) => count + session.events.length, 0) : 0
  return { ok: true, version: 1, config, repository, repositoryError, devices, deviceErrors, pendingMessages, busy: rt.busy, last: rt.last || await json(join(rt.stateRoot, 'last-run.json')), nextAt: config.enabled ? (rt.nextAt || nextCronAt(config.cron, Date.now()) || null) : null }
}
async function body(req) {
  const chunks = []; let size = 0
  for await (const chunk of req) { size += chunk.length; if (size > 65536) throw new Error('请求过大'); chunks.push(chunk) }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
export function apply(ctx, raw = {}) {
  const rt = createRuntime(ctx, raw.stateRoot ? resolve(raw.stateRoot) : undefined)
  const route = (path, methods, operation) => ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler: async (req, res) => {
    const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)) }
    if (!methods.includes(req.method)) return send(405, { ok: false, error: 'method-not-allowed' })
    try { send(200, await operation(req)) } catch (error) { send(400, { ok: false, error: error.message }) }
  } }), 'session-sync.' + path)
  route('/session-sync/status', ['GET'], () => status(rt))
  route('/session-sync/config', ['GET', 'POST'], async req => {
    if (req.method === 'GET') return { ok: true, config: await loadConfig(rt) }
    if (rt.busy || rt.configBusy) throw new Error('同步或配置正在执行，请稍后重试')
    rt.configBusy = true
    try {
      const patch = await body(req)
      if (Array.isArray(patch.sources)) {
        patch.sources = patch.sources.filter(source => source.enabled !== false)
        for (const source of patch.sources) if (!source.kind) {
          if (!isAbsolute(source.path || '')) throw new Error('会话输入必须是绝对地址')
          source.kind = await detectSourceKind(source.path)
        }
      }
      const cfg = validateConfig({ ...await loadConfig(rt), ...patch })
      await atomic(join(rt.stateRoot, 'config.json'), JSON.stringify(cfg, null, 2))
      rt.nextAt = 0
      return { ok: true, config: cfg }
    } finally { rt.configBusy = false }
  })
  route('/session-sync/run', ['POST'], () => runOnce(rt))
  route('/session-sync/v1/export', ['GET'], async req => {
    const cfg = await loadConfig(rt), url = new URL(req.url, 'http://local')
    return { ok: true, ...await readArchive(cfg.repository, Number(url.searchParams.get('start') || 0), Number(url.searchParams.get('end') || Date.now())) }
  })
  ctx.effect(() => {
    let alive = true
    const tick = async () => {
      const cfg = await loadConfig(rt)
      if (!alive || !cfg.enabled || rt.busy) return
      const now = Date.now()
      if (!rt.nextAt) rt.nextAt = nextCronAt(cfg.cron, now) || 0
      if (!rt.nextAt || now < rt.nextAt) return
      rt.nextAt = nextCronAt(cfg.cron, now + 1000) || 0
      await runOnce(rt, 'scheduled')
    }
    tick().catch(() => {})
    const timer = setInterval(() => tick().catch(() => {}), 15_000)
    timer.unref?.()
    return () => { alive = false; clearInterval(timer) }
  }, 'session-sync.scheduler')
}
