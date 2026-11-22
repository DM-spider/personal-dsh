/** Read-only adapters. Canonical message event protocol v1, independent of report summaries. */
import { createHash } from 'node:crypto'
import { readdir, readFile, lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, posix, win32 } from 'node:path'

export const DAY = 86_400_000
/** 默认采集窗口（天）；面板可改，validateConfig 限制在 1–365。 */
export const DEFAULT_WINDOW_DAYS = 7
export const hash = value => createHash('sha256').update(String(value)).digest('hex')
export const pathKey = value => (win32.isAbsolute(String(value || '')) ? win32.normalize(String(value)) : posix.normalize(String(value || ''))).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() || '/'
export const safeName = value => (String(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 48) || 'unknown').replace(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, '_$1$2')
export function projectOf(cwd, root) {
  const key = pathKey(cwd), base = pathKey(root)
  if (key === base || !key.startsWith(base === '/' ? base : base + '/')) return null
  const name = key.slice(base === '/' ? 1 : base.length + 1).split('/')[0]
  if (!name || name === '.' || name === '..') return null
  const path = String(root).replace(/[\\/]+$/, '') + (String(root).includes('\\') ? '\\' : '/') + name
  // 仓库里的项目目录直接用项目名（项目根目录下第一级目录，统一小写），不再附路径指纹。
  return { path, key: safeName(name) }
}

const projectMarkers = new Set(['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'Package.swift', 'Makefile'])
const supportDirectories = new Set(['node_modules', 'src', 'lib', 'test', 'tests', 'docs', 'dist', 'build', 'target', 'vendor', 'assets', 'public', 'scripts', 'config', 'coverage', 'venv', '__pycache__'])

export function createSessionProjectResolver(config) {
  const legacyScopes = Array.isArray(config.categories)
  const roots = legacyScopes ? config.categories.map(item => item.path) : [config.projectRoot]
  const scopes = roots.filter(Boolean).map(pathKey).sort((a, b) => b.length - a.length)
  const defaultScope = !legacyScopes && scopes[0] === pathKey(homedir())
  const markerCache = new Map(), projectCache = new Map()
  const hasMarker = (dir, foreign) => {
    if (foreign) return false
    if (!markerCache.has(dir)) markerCache.set(dir, readdir(dir).then(entries => entries.some(name => projectMarkers.has(name)), () => false))
    return markerCache.get(dir)
  }
  async function locate(cwd) {
    if (typeof cwd !== 'string' || !(posix.isAbsolute(cwd) || win32.isAbsolute(cwd))) return null
    const flavor = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(cwd) ? win32 : posix
    const dir = flavor.normalize(cwd)
    const key = pathKey(dir)
    const scope = scopes.find(base => key === base || key.startsWith(base === '/' ? base : base + '/'))
    if (!scope || (defaultScope && key === scope)) return null
    const foreign = !isAbsolute(dir)
    const lineage = []
    for (let current = dir; ; current = flavor.dirname(current)) {
      const atRoot = pathKey(current) === scope
      lineage.unshift(current)
      if (!(defaultScope && atRoot) && await hasMarker(current, foreign)) return at(current)
      if (atRoot || flavor.dirname(current) === current) break
    }
    const support = lineage.findIndex((path, index) => index > 0 && supportDirectories.has(flavor.basename(path).toLowerCase()))
    return at(lineage[(support > 0 ? support : lineage.length) - 1])

    function at(path) {
      const name = flavor.basename(path)
      return name ? { project: { path, name, key: safeName(name.toLowerCase()) } } : null
    }
  }
  return cwd => {
    if (!projectCache.has(cwd)) projectCache.set(cwd, locate(cwd))
    return projectCache.get(cwd)
  }
}

export const outsideProjectCode = config => Array.isArray(config.categories) ? 'outside-categories' : 'outside-project-root'

/** Identify standard folders or sample custom folders without reading entire transcripts. */
export async function detectSourceKind(path) {
  const key = pathKey(path)
  if (/\/(?:\.codex\/sessions|codex)(?:\/|$)/.test(key)) return 'codex'
  if (/\/(?:\.claude\/projects|claude)(?:\/|$)/.test(key)) return 'claude'
  if (/\/(?:\.workbuddy(?:-ai)?\/projects|workbuddy)(?:\/|$)/.test(key)) return 'workbuddy'
  const queue = [path]
  let visited = 0, sampled = 0
  while (queue.length && visited++ < 32 && sampled < 8) {
    const file = queue.shift()
    const info = await lstat(file)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      for (const entry of await readdir(file, { withFileTypes: true })) {
        if (!entry.isSymbolicLink() && !entry.name.startsWith('.') && entry.name !== 'node_modules'
          && (entry.isDirectory() || entry.name.endsWith('.jsonl'))) queue.push(join(file, entry.name))
      }
    } else if (info.isFile() && file.endsWith('.jsonl')) {
      sampled++
      const handle = await open(file, 'r')
      let text
      try {
        const buffer = Buffer.alloc(65_536)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        text = buffer.toString('utf8', 0, bytesRead)
      } finally { await handle.close() }
      for (const line of text.split('\n')) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        if (row?.type === 'session_meta' || (row?.type === 'response_item' && row.payload)) return 'codex'
        if (row?.type === 'message' && (row.role || row.message?.role)) return 'workbuddy'
        if (['user', 'assistant'].includes(row?.type) && row.message) return 'claude'
      }
    }
  }
  throw new Error('无法识别会话目录，请填写 Codex、Claude Code 或 WorkBuddy 的会话目录')
}

async function* files(root) {
  const queue = [root]
  while (queue.length) {
    const dir = queue.pop()
    const info = await lstat(dir)
    if (info.isSymbolicLink()) continue
    if (info.isFile()) { if (dir.endsWith('.jsonl')) yield dir; continue }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ['.git', 'node_modules'].includes(entry.name)) continue
      if (entry.isDirectory()) queue.push(join(dir, entry.name))
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield join(dir, entry.name)
    }
  }
}

const textOf = value => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(x => ['text', 'input_text', 'output_text'].includes(x?.type)).map(x => x.text || '').join('\n') : ''
function timeOf(value) {
  if (typeof value === 'number') return value < 1e11 ? value * 1000 : value
  return Date.parse(value)
}
function object(value) {
  if (typeof value !== 'string') return value || {}
  try { return JSON.parse(value) } catch { return { input: value } }
}

function normalizeRow(kind, row) {
  const result = []
  const at = timeOf(row.timestamp ?? row.time)
  if (!Number.isFinite(at)) return result
  const native = row.uuid ?? row.id ?? row.ordinal ?? row.seq
  const add = (type, data, suffix = '') => result.push({ time: at, type, data, nativeId: native === undefined ? '' : String(native) + suffix })
  if (kind === 'dsh') {
    if (['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/start', 'turn/end'].includes(row.type)) {
      const data = row.data || {}
      // Store transcript text/tool metadata, not binary attachments or injected system events.
      if (row.type === 'user/message') add(row.type, { content: textOf(data.content) })
      else if (row.type === 'assistant/message') add(row.type, { message: { content: textOf(data.message?.content) } })
      else if (row.type === 'tool/result') add(row.type, { message: { content: textOf(data.message?.content), isError: Boolean(data.message?.isError), toolCallId: data.message?.toolCallId || '' } })
      else add(row.type, data)
    }
  } else if (kind === 'codex') {
    const p = row.payload || {}
    if (row.type === 'event_msg') {
      if (p.type === 'task_started') add('turn/start', { internal: p.turn_attribution?.turn_trigger === 'guardian_review' })
      if (['task_complete', 'turn_completed', 'turn_aborted', 'task_aborted'].includes(p.type)) add('turn/end', { reason: { kind: p.type.includes('abort') ? 'aborted' : 'completed' } })
    }
    if (row.type === 'response_item') {
      if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
        const text = textOf(p.content)
        if (p.role === 'user' && text) add('turn/start', { synthetic: true }, ':start')
        if (text) add(p.role + '/message', p.role === 'user' ? { content: text } : { message: { content: text } })
      }
      if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) add('tool/call', { name: p.name || p.type, arguments: object(p.arguments || p.input || p.command), callId: p.call_id || '' })
      if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) add('tool/result', { message: { content: textOf(p.output) || String(p.error || ''), isError: Boolean(p.error), toolCallId: p.call_id || '' } })
    }
  } else {
    // Claude Code and WorkBuddy have distinct message envelopes.
    if (row.isSidechain) return result
    const role = kind === 'workbuddy' ? row.role || row.message?.role : row.type
    const content = kind === 'workbuddy' ? row.content ?? row.message?.content : row.message?.content
    const blocks = Array.isArray(content) ? content : []
    const text = textOf(content)
    if (role === 'user' && text) { add('turn/start', {}, ':start'); add('user/message', { content: text }) }
    if (role === 'assistant' && text) add('assistant/message', { message: { content: text } })
    for (const [i, b] of blocks.entries()) {
      if (['tool_use', 'function_call', 'tool-call'].includes(b.type)) add('tool/call', { name: b.name || b.function?.name || '', arguments: object(b.input || b.arguments || b.function?.arguments), callId: b.id || b.call_id || '' }, ':' + i)
      if (['tool_result', 'function_call_output', 'tool-result'].includes(b.type)) add('tool/result', { message: { content: textOf(b.content || b.output), isError: Boolean(b.is_error), toolCallId: b.tool_use_id || b.call_id || '' } }, ':' + i)
    }
    for (const [i, b] of (row.tool_calls || []).entries()) add('tool/call', { name: b.function?.name || b.name, arguments: object(b.function?.arguments || b.arguments), callId: b.id }, ':call:' + i)
    if (role === 'tool') add('tool/result', { message: { content: text, isError: Boolean(row.is_error), toolCallId: row.tool_call_id || '' } })
    // Claude assistant text alone is not evidence of successful task completion.
  }
  return result
}

export async function collectSources(config, sessionQuery, now = Date.now(), locate = createSessionProjectResolver(config)) {
  const days = Number.isInteger(config.windowDays) && config.windowDays > 0 ? config.windowDays : DEFAULT_WINDOW_DAYS
  const start = now - days * DAY, sessions = new Map(), errors = [], warnings = []
  const keep = async (kind, id, cwd, title, rows) => {
    const location = await locate(cwd)
    if (!location) { warnings.push({ source: kind, code: outsideProjectCode(config), sessionId: id }); return }
    const key = kind + ':' + id
    let entry = sessions.get(key)
    if (!entry) { entry = { id: key, sessionId: id, source: kind, cwd, ...location, title: title || '', events: [] }; sessions.set(key, entry) }
    const occurrences = new Map()
    for (const row of rows) for (const event of normalizeRow(kind, row)) {
      if (event.time < start || event.time > now) continue
      const base = event.nativeId ? hash(`${event.nativeId}:${event.type}`) : hash(JSON.stringify([event.time, event.type, event.data]))
      const count = occurrences.get(base) || 0; occurrences.set(base, count + 1)
      const id = base + ':' + count
      entry.events.push({ id, seq: event.nativeId || id, time: event.time, type: event.type, data: event.data })
    }
  }
  for (const source of config.sources.filter(x => x.enabled)) {
    try {
      if (source.kind === 'dsh') {
        if (!sessionQuery?.listSessions || !sessionQuery?.readSession) throw new Error('DSH 会话接口不可用')
        for (const record of await sessionQuery.listSessions()) {
          const header = record.header || record
          if (!header.id) continue
          try {
            const snapshot = await sessionQuery.readSession(header.id)
            const events = snapshot?.events || []
            const title = events.filter(x => x.type === 'session/title').at(-1)?.data?.title || ''
            await keep('dsh', String(header.id), header.cwd || snapshot?.header?.cwd || '', title, events)
          } catch (error) { errors.push({ source: 'dsh', sessionId: header.id, message: error.message }) }
        }
        continue
      }
      for await (const file of files(source.path)) {
        try {
          const text = await readFile(file, 'utf8')
          const lines = text.split('\n')
          // A final unterminated row may still be being written. Retry it next run.
          lines.pop()
          const rows = []
          for (const line of lines) if (line.trim()) {
            try { rows.push(JSON.parse(line)) } catch { throw new Error('包含不可解析的完整 JSONL 行') }
          }
          const metadata = rows.find(x => x.type === 'session_meta')?.payload || {}
          const withCwd = rows.find(x => typeof x.cwd === 'string' && x.cwd)
          const cwd = metadata.cwd || withCwd?.cwd || ''
          const id = metadata.id || rows.find(x => x.sessionId)?.sessionId || basename(file, '.jsonl')
          const title = rows.find(x => x.type === 'ai-title')?.aiTitle || ''
          await keep(source.kind, String(id), cwd, title, rows)
        } catch (error) { errors.push({ source: source.kind, path: file, message: error.message }) }
      }
    } catch (error) { errors.push({ source: source.kind, path: source.path, message: error.message }) }
  }
  return { sessions: [...sessions.values()].filter(x => x.events.length), errors, warnings, start, end: now }
}
