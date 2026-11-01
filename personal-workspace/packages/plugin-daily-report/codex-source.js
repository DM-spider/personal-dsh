/**
 * Codex 会话来源适配器（只读）
 *
 * 数据位置：~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl
 * 每行一个事件：{ timestamp, ordinal, type, payload }
 *   session_meta        会话 id / cwd / 创建时间
 *   response_item/message        对话消息（role: user | assistant）
 *   response_item/function_call  工具调用（也兼容 custom_tool_call / local_shell_call）
 *   event_msg/task_started       轮次开始
 *   event_msg/turn_aborted       轮次中断
 *
 * 注意：用户消息里会混入 <environment_context> 之类的注入内容，不算用户请求，要剥掉。
 */
import { readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_TURNS = 400

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max) + '…' : value
}

function parseJson(value) {
  if (typeof value !== 'string' || !value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (_error) {
    return {}
  }
}

function isoToMs(value) {
  const time = Date.parse(String(value || ''))
  return Number.isFinite(time) ? time : null
}

function stripEnvironment(text) {
  let value = String(text || '')
  const known = ['environment_context', 'user_instructions', 'external_codex_apps_open_page', 'codex_internal_context', 'system_reminder']
  for (const tag of known) {
    value = value.replace(new RegExp('<' + tag + '[^>]*>[\\s\\S]*?</' + tag + '>', 'gi'), '')
  }
  // 兜底：去掉任何成对的自定义标签块（Codex 会把内部上下文包成自定义标签写进日志）。
  value = value.replace(/<([a-z][\w-]*)[^>]*>[\s\S]*?<\/\1>/gi, '')
  return value.trim()
}

function messageText(payload) {
  if (!Array.isArray(payload.content)) return ''
  return payload.content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim()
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

function newTurn(at, index) {
  return { index, startedAt: at, endedAt: null, endKind: null, internal: false, requests: [], actions: [], results: [], errors: [] }
}

/**
 * 解析一个 rollout 文件；当天没有任何事件就返回 null。
 * @param {string} path
 * @param {{start:number,end:number}} window
 */
async function parseRollout(path, window) {
  let text = ''
  try {
    text = await readFile(path, 'utf8')
  } catch (_error) {
    return null
  }
  const turns = []
  let current = null
  let sessionId = ''
  let cwd = ''
  let firstAt = null

  const ensure = (at) => {
    if (!current) {
      current = newTurn(at, turns.length + 1)
      turns.push(current)
    }
    return current
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let row
    try {
      row = JSON.parse(line)
    } catch (_error) {
      continue
    }
    const at = isoToMs(row.timestamp)
    if (at === null) continue
    const payload = row.payload || {}

    if (row.type === 'session_meta') {
      sessionId = String(payload.id || payload.session_id || '')
      cwd = String(payload.cwd || '')
      firstAt = firstAt === null ? at : firstAt
      continue
    }
    if (at < window.start || at >= window.end) continue

    if (row.type === 'event_msg') {
      const kind = String(payload.type || '')
      if (kind === 'task_started') {
        const trigger = payload.turn_attribution && payload.turn_attribution.turn_trigger
        current = newTurn(at, turns.length + 1)
        // guardian_review 之类是 Codex 自己的内部审查轮，不算用户工作，整轮丢弃。
        current.internal = trigger === 'guardian_review'
        turns.push(current)
        continue
      }
      if (kind === 'task_complete' || kind === 'turn_completed') {
        const turn = ensure(at)
        turn.endKind = 'completed'
        turn.endedAt = at
        continue
      }
      if (kind === 'turn_aborted' || kind === 'task_aborted') {
        const turn = ensure(at)
        turn.endKind = 'aborted'
        turn.endedAt = at
        continue
      }
      continue
    }
    if (row.type !== 'response_item') continue

    const kind = String(payload.type || '')
    if (kind === 'message') {
      const role = String(payload.role || '')
      const body = messageText(payload)
      if (role === 'user') {
        if (ensure(at).internal) continue
        const cleaned = stripEnvironment(body)
        // Codex 会把内部提示（例如"以下是 Codex agent history…"）当用户消息写进日志。
        if (!cleaned || /^The following is the Codex agent history/i.test(cleaned)) continue
        ensure(at).requests.push({ text: clip(cleaned, 500), seq: row.ordinal, at })
      } else if (role === 'assistant') {
        if (body) ensure(at).results.push({ text: clip(body, 600), seq: row.ordinal })
      }
      continue
    }
    if (kind === 'function_call' || kind === 'custom_tool_call' || kind === 'local_shell_call') {
      const raw = payload.arguments || payload.input || payload.command || ''
      ensure(at).actions.push({
        name: String(payload.name || kind),
        args: parseJson(typeof raw === 'string' ? raw : JSON.stringify(raw)),
        seq: row.ordinal,
      })
      continue
    }
    if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      if (payload.error) {
        ensure(at).errors.push({
          tool: String(payload.name || 'tool'),
          message: clip(String(payload.error), 220),
          seq: row.ordinal,
          at,
        })
      }
      continue
    }
  }

  const kept = turns
    .filter((turn) => !turn.internal)
    .filter((turn) => turn.requests.length || turn.actions.length || turn.results.length || turn.endKind)
    .slice(0, MAX_TURNS)
  if (kept.length === 0) return null

  const firstRequest = kept.find((turn) => turn.requests.length > 0)
  const title = firstRequest
    ? clip(firstRequest.requests[0].text, 60)
    : cwd.split(/[\\/]/).filter(Boolean).pop() || 'Codex 会话'

  return {
    id: 'codex:' + (sessionId || path),
    source: 'codex',
    title,
    cwd,
    createdAt: firstAt,
    turns: kept,
    stats: statsOf(kept),
    products: [],
    firstAt: kept[0].startedAt,
    lastAt: Math.max(...kept.map((turn) => turn.endedAt || turn.startedAt)),
  }
}

/**
 * 收集一个时间窗内的 Codex 会话。
 * Codex 按 <YYYY>/<MM>/<DD>/ 分目录，所以窗口跨天时要逐个目录读。
 * @param {{root:string, start:number, end:number}} options
 */
export async function collectCodexRange(options) {
  const root = options.root || join(homedir(), '.codex', 'sessions')
  const window = { start: options.start, end: options.end }
  const sessions = []
  const unreadable = []
  let found = 0

  // Directory dates describe creation, not last activity. An old rollout can contain today's messages.
  const queue = [root]
  while (queue.length) {
    const dir = queue.pop()
    let files = []
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) queue.push(join(dir, entry.name))
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(entry.name)
      }
    } catch (error) {
      unreadable.push({ path: dir, message: error.message })
      continue
    }
    found += files.length
    for (const file of files.sort()) {
      const full = join(dir, file)
      const session = await parseRollout(full, window)
      if (session) sessions.push(session)
    }
  }

  return { sessions, root, files: found, scanned: found, unreadable }
}
