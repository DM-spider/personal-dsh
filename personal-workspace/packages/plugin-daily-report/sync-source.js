/** Read-only session archive protocol v1. No imports from another plugin's implementation. */
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { containsPath } from './project-scope.js'
const FORMAT = 'personal-session-archive/v1'
const SESSION_DIRECTORY = /^(dsh|codex|claude|workbuddy)-[a-f0-9]{24}$/
async function json(file) { return JSON.parse(await readFile(file, 'utf8')) }
export async function archiveRootOf(path) {
  if (!isAbsolute(path)) return null
  let cursor = resolve(path)
  while (true) {
    try {
      if ((await json(join(cursor, '.session-archive.json')))?.format === FORMAT) return cursor
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error }
    const parent = dirname(cursor)
    if (parent === cursor) return null
    cursor = parent
  }
}

function archiveProjectName(root, directory, meta, depth) {
  const parts = relative(root, directory).split(sep)
  if (depth !== 4) return parts.at(-2)
  if (typeof meta.project === 'string' && meta.project.trim()) return meta.project.trim()
  if (containsPath(meta.projectPath, meta.cwd)) {
    const path = meta.projectPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const child = meta.cwd.replace(/\\/g, '/').slice(path.length).split('/').filter(Boolean)[0]
    if (child) return child
  }
  return parts[0]
}
export async function collectArchiveRange(root, start, end, { projectOnly = false } = {}) {
  const selected = resolve(root)
  root = await archiveRootOf(selected)
  if (!root) throw new Error('不是受支持的会话仓库')
  const parts = relative(root, selected).split(sep).filter(Boolean)
  const projectError = '请选择会话同步库中的具体项目目录，或直接存放会话的顶层目录'
  if (projectOnly && (![1, 2].includes(parts.length) || parts[0].startsWith('.') || SESSION_DIRECTORY.test(parts.at(-1)))) throw new Error(projectError)
  let cursor = root
  for (const part of ['', ...parts]) {
    if (part) cursor = join(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) throw new Error('会话目录不能是符号链接或目录联接')
  }
  const sessions = new Map(), devices = [], errors = []
  const projects = new Set()
  const depth = parts.length
  const maxDepth = projectOnly ? depth + 1 : 4
  let hasDirectSessions = false
  const queue = [{ dir: selected, depth }]
  while (queue.length) {
    const { dir, depth } = queue.pop()
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink() || item.name === '.git' || (depth === 0 && item.name === '.devices')) continue
      const file = join(dir, item.name)
      if (item.isDirectory()) {
        if (depth < maxDepth && (!projectOnly || SESSION_DIRECTORY.test(item.name))) queue.push({ dir: file, depth: depth + 1 })
        continue
      }
      if ((projectOnly ? depth !== maxDepth : ![2, 3, 4].includes(depth)) || item.name !== 'meta.json') continue
      try {
        const meta = await json(file)
        if (meta.format !== FORMAT || !['dsh', 'codex', 'claude', 'workbuddy'].includes(meta.source)) throw new Error('不支持的会话格式')
        if (depth !== 4 && (!basename(dir).startsWith(meta.source + '-') || !SESSION_DIRECTORY.test(basename(dir)))) throw new Error('会话目录格式不正确')
        if (projectOnly) hasDirectSessions = true
        const messages = join(dir, 'messages.jsonl')
        if ((await lstat(messages)).isSymbolicLink()) throw new Error('消息文件为符号链接')
        const archiveProject = archiveProjectName(root, dir, meta, depth)
        projects.add(archiveProject)
        const events = (await readFile(messages, 'utf8')).split('\n').filter(Boolean).map(x => JSON.parse(x)).filter(x => x.time >= start && x.time < end)
        if (!events.length) continue
        const id = meta.source === 'dsh' ? meta.sessionId : meta.source + ':' + meta.sessionId
        const key = id + ':' + String(meta.cwd).toLowerCase().replace(/\\/g, '/')
        let session = sessions.get(key)
        if (!session) { session = { ...meta, archived: true, archivePaths: [], archiveProject, id, events: new Map() }; sessions.set(key, session) }
        else if (!session.category && meta.category) Object.assign(session, { category: meta.category, project: meta.project, projectPath: meta.projectPath, cwd: meta.cwd })
        if (depth !== 4) session.archiveProject = archiveProject
        if (!session.archivePaths.includes(dir)) session.archivePaths.push(dir)
        for (const event of events) if (depth !== 4 || !session.events.has(event.id)) session.events.set(event.id, event)
      } catch (error) { errors.push({ path: file, message: error.message }) }
    }
  }
  if (projectOnly && parts.length === 1 && !hasDirectSessions && !errors.length) throw new Error(projectError)
  const deviceDir = join(root, '.devices')
  try {
    if ((await lstat(deviceDir)).isDirectory()) {
      for (const item of await readdir(deviceDir, { withFileTypes: true })) {
        if (!item.isFile() || !item.name.endsWith('.json')) continue
        const file = join(deviceDir, item.name)
        try { devices.push(await json(file)) } catch (error) { errors.push({ path: file, message: error.message }) }
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') errors.push({ path: deviceDir, message: error.message })
  }
  return { sessions: [...sessions.values()].map(x => ({ ...x, events: [...x.events.values()].sort((a, b) => a.time - b.time) })), projects: [...projects], devices, errors }
}

function turnKey(turn) {
  const request = turn.requests?.[0]
  return request ? JSON.stringify([request.at || turn.startedAt, String(request.text || '').replace(/\s+/g, ' ').trim()]) : 'event:' + turn.startedAt
}
function combine(left, right) {
  // Multiset union: collapse duplicate copies, preserve repeated identical calls in one transcript.
  const signature = item => {
    const copy = { ...item }; delete copy.seq; delete copy.callId
    return JSON.stringify(copy)
  }
  const counts = new Map(), seen = new Map(), output = [...left]
  for (const item of left) { const key = signature(item); counts.set(key, (counts.get(key) || 0) + 1) }
  for (const item of right) {
    const key = signature(item), count = (seen.get(key) || 0) + 1; seen.set(key, count)
    if (count > (counts.get(key) || 0)) output.push(item)
  }
  return output
}
export function mergeSessionEntries(entries, makeEntry) {
  const sessions = new Map()
  for (const entry of entries) {
    const key = JSON.stringify([entry.projectKey, entry.source, entry.id, String(entry.cwd).toLowerCase().replace(/\\/g, '/')])
    let previous = sessions.get(key)
    if (!previous) { previous = { ...entry, archivePaths: [...entry.archivePaths || []], turnsByKey: new Map() }; sessions.set(key, previous) }
    else previous.archivePaths = [...new Set([...previous.archivePaths, ...entry.archivePaths || []])]
    for (const turn of entry.turns) {
      const key = turnKey(turn), old = previous.turnsByKey.get(key)
      if (!old) previous.turnsByKey.set(key, { ...turn, requests: [...turn.requests], actions: [...turn.actions], results: [...turn.results], errors: [...turn.errors] })
      else {
        for (const field of ['requests', 'actions', 'results', 'errors']) old[field] = combine(old[field], turn[field])
        if (!old.endedAt && turn.endedAt) { old.endedAt = turn.endedAt; old.endKind = turn.endKind }
      }
    }
  }
  return [...sessions.values()].map(({ turnsByKey, ...entry }) =>
    makeEntry(entry, [...turnsByKey.values()].sort((left, right) => left.startedAt - right.startedAt)))
}

/** Local WorkBuddy transcript reader, so a collector's own WorkBuddy chats also enter reports. */
export async function collectWorkBuddyRange(root, start, end, { humanOnly = false } = {}) {
  const sessions = [], errors = [], queue = [root]
  while (queue.length) {
    const dir = queue.pop()
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (error) { errors.push({ path: dir, message: error.message }); continue }
    for (const item of entries) {
      if (item.isSymbolicLink()) continue
      const file = join(dir, item.name)
      if (item.isDirectory()) { if (!humanOnly || item.name !== 'subagents') queue.push(file); continue }
      if (!item.name.endsWith('.jsonl')) continue
      try {
        const lines = (await readFile(file, 'utf8')).split('\n'); lines.pop()
        const rows = lines.filter(Boolean).map(x => JSON.parse(x)), events = []
        let cwd = '', id = item.name.replace(/\.jsonl$/, ''), title = ''
        const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.filter(x => ['text', 'input_text', 'output_text'].includes(x.type)).map(x => x.text || '').join('\n') : ''
        for (const row of rows) {
          cwd = row.cwd || cwd; id = row.sessionId || id; title = row.aiTitle || title
          const at = typeof row.timestamp === 'number' ? (row.timestamp < 1e11 ? row.timestamp * 1000 : row.timestamp) : Date.parse(row.timestamp)
          if (!(at >= start && at < end)) continue
          const role = row.role || row.message?.role, content = row.content ?? row.message?.content, text = textOf(content)
          const add = (type, data) => events.push({ seq: row.id || events.length, time: at, type, data })
          if (role === 'user' && text) { add('turn/start', {}); add('user/message', { content: text }) }
          if (role === 'assistant' && text) add('assistant/message', { message: { content: text } })
          for (const block of Array.isArray(content) ? content : []) {
            if (['tool_use', 'function_call', 'tool-call'].includes(block.type)) add('tool/call', { name: block.name || block.function?.name || '', arguments: block.input || block.arguments || block.function?.arguments || {}, callId: block.id || block.call_id || '' })
            if (['tool_result', 'function_call_output', 'tool-result'].includes(block.type)) add('tool/result', { message: { content: textOf(block.content || block.output), isError: Boolean(block.is_error), toolCallId: block.tool_use_id || block.call_id || '' } })
          }
          for (const call of row.tool_calls || []) add('tool/call', { name: call.function?.name || call.name, arguments: call.function?.arguments || call.arguments || {}, callId: call.id })
          if (role === 'tool') add('tool/result', { message: { content: text, isError: Boolean(row.is_error), toolCallId: row.tool_call_id || '' } })
        }
        if (events.length) sessions.push({ id: 'workbuddy:' + id, source: 'workbuddy', cwd, title, events })
      } catch (error) { errors.push({ path: file, message: error.message }) }
    }
  }
  return { sessions, errors }
}
