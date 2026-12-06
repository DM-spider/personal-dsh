/**
 * OpenCode 会话来源适配器（只读）
 *
 * 位置：~/.local/share/opencode/opencode.db（SQLite）
 *   session_v2      —— 会话：directory（cwd）、title、parent_id（子代理会话）
 *   session_message —— 消息：type=user（data.text）/ assistant（data.content[]）/ idle（data.outcome）
 *   session_part    —— 工具等部件：type、call_id、data（ToolPart：tool + state.input / state.content）
 *
 * assistant 的 content 里：text 是结论，reasoning 是思考（跳过），tool 是工具调用
 * （state.status = streaming / running / completed / error，completed 带 input 与 content）。
 * idle 消息表示这一轮结束：outcome=succeeded 记完成，failed 记报错。
 *
 * 只读打开，OpenCode 正在运行时也能读；库不存在或版本不匹配时返回可读的失败原因。
 */
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const MAX_TURNS = 400

function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max) + '…' : value
}

function clipHeadTail(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  if (max < 40) return value.slice(0, max) + '…'
  const head = Math.floor(max * 0.4)
  const tail = max - head - 3
  return value.slice(0, head).trimEnd() + ' … ' + value.slice(value.length - tail).trimStart()
}

function msOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  const time = Date.parse(String(value || ''))
  return Number.isFinite(time) ? time : null
}

function parseJson(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function newTurn(at) {
  return { startedAt: at, endedAt: null, endKind: null, requests: [], actions: [], results: [], errors: [] }
}

function closeTurn(turn, at) {
  if (!turn || !turn.results.length || turn.endKind) return
  turn.endKind = 'completed'
  turn.endedAt = at
}

function textOfContent(content) {
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

/** 工具部件在库里可能是 data 里的 ToolPart，也可能是消息 content 里的内存结构。 */
function toolOf(part, callId) {
  const state = (part && part.state) || {}
  const name = String(part.tool || part.toolName || part.name || '').trim()
  if (!name) return null
  const rawInput = state.input !== undefined ? state.input : part.input !== undefined ? part.input : part.args
  const input = typeof rawInput === 'string' ? (parseJson(rawInput) || {}) : (rawInput && typeof rawInput === 'object' ? rawInput : {})
  const status = String(state.status || part.status || '').toLowerCase()
  let message = ''
  if (status === 'error' || status === 'failed') {
    const error = state.error || part.error
    message = typeof error === 'string' ? error : String((error && (error.message || error.type)) || state.metadata?.error || '')
  }
  return {
    name,
    input,
    callId: String(callId || part.callID || part.call_id || part.id || ''),
    failed: status === 'error' || status === 'failed',
    message,
  }
}

function appendTool(turn, tool, at) {
  if (!tool) return
  turn.actions.push({ name: tool.name, args: tool.input, callId: tool.callId })
  if (tool.failed) turn.errors.push({ tool: tool.name, message: clip(tool.message || '工具调用失败', 220), seq: tool.callId || null, at })
}

function buildTurns(rows, partsByMessage, window) {
  const ordered = rows
    .map((row) => ({ row, at: msOf((row.data || {}).time?.created ?? row.time_created) }))
    .filter((item) => item.at !== null && item.at >= window.start && item.at < window.end)
    .sort((left, right) => left.at - right.at)

  const turns = []
  let current = null
  let lastAt = 0

  for (const { row, at } of ordered) {
    const data = parseJson(row.data) || {}
    const type = String(row.type || '')

    if (type === 'user') {
      const text = String(data.text || '').trim()
      if (!text) continue
      if (current) closeTurn(current, lastAt)
      current = newTurn(at)
      current.requests.push({ text: clip(text, 500), seq: row.id || null, at })
      turns.push(current)
      lastAt = at
      continue
    }

    if (!current) continue

    if (type === 'assistant') {
      const content = Array.isArray(data.content) ? data.content : []
      const text = textOfContent(content)
      if (text) {
        current.results.push({ text: clipHeadTail(text, 600), seq: row.id || null })
        lastAt = at
      }
      for (const part of content) {
        if (!part || (part.type !== 'tool' && !String(part.type || '').startsWith('tool-'))) continue
        appendTool(current, toolOf(part, part.callID), at)
        lastAt = at
      }
      // 工具部件也可能单独存在 session_part 里，按消息挂回本轮。
      for (const tool of partsByMessage.get(row.id) || []) {
        appendTool(current, tool, at)
        lastAt = at
      }
      // 早期版本不用 idle 消息，assistant 的 finish 也能说明这一轮结束。
      if (text && ['stop', 'end', 'length'].includes(String(data.finish || ''))) closeTurn(current, at)
      continue
    }

    if (type === 'idle') {
      const outcome = String(data.outcome || '')
      if (outcome === 'failed') {
        current.endKind = 'error'
        current.endedAt = at
        const error = data.error || {}
        current.errors.push({ tool: '', message: clip(error.message || error.type || '这一轮失败', 220), seq: row.id || null, at })
      } else if (outcome === 'succeeded') {
        closeTurn(current, at)
        if (!current.endKind) {
          current.endKind = 'completed'
          current.endedAt = at
        }
      }
      lastAt = at
      continue
    }

    // shell / compaction / synthetic / system / skill 等不是用户请求，也不当结论。
    if (type === 'shell' || type === 'compaction') {
      const output = data.output && typeof data.output.output === 'string' ? data.output.output : ''
      if (output) current.results.push({ text: clip(output, 400), seq: row.id || null })
      lastAt = at
    }
  }

  return turns
    .filter((turn) => turn.requests.length > 0 || turn.actions.length > 0 || turn.results.length > 0 || turn.endKind)
    .slice(0, MAX_TURNS)
}

/**
 * 把来源路径收成 opencode.db：允许直接选库文件，也允许选 OpenCode 的数据目录。
 * @param {string} path
 * @returns {Promise<string|null>}
 */
export async function resolveOpenCodeDatabase(path) {
  if (!path || !isAbsolute(path)) return null
  const info = await stat(path).catch(() => null)
  if (!info) return null
  if (info.isFile()) return /opencode\.db$/i.test(path) ? path : null
  if (!info.isDirectory()) return null
  const file = join(path, 'opencode.db')
  return existsSync(file) ? file : null
}

async function openDatabase(file) {
  // node:sqlite 只在较新的运行时里有；缺了就把来源标成不可读，不影响其他来源。
  const { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(file, { readOnly: true })
}

function partsOfSession(db, sessionId) {
  const map = new Map()
  let rows = []
  try {
    rows = db.prepare('SELECT message_id AS messageId, type, call_id AS callId, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal').all(sessionId)
  } catch (_error) {
    return map
  }
  for (const row of rows) {
    const type = String(row.type || '')
    const data = parseJson(row.data) || {}
    const partType = String(data.type || type)
    if (partType !== 'tool' && !partType.startsWith('tool-') && type !== 'tool') continue
    const tool = toolOf({ ...data, type: partType }, row.callId)
    if (!tool) continue
    if (!map.has(row.messageId)) map.set(row.messageId, [])
    map.get(row.messageId).push(tool)
  }
  return map
}

/**
 * 收集一个时间窗内的 OpenCode 会话。
 * @param {{root:string, start:number, end:number, humanOnly?:boolean}} options
 */
export async function collectOpenCodeRange(options) {
  const { root, start, end } = options
  const window = { start, end }
  const file = await resolveOpenCodeDatabase(root)
  if (!file) {
    return {
      sessions: [],
      root,
      files: 0,
      unreadable: [{ path: root, message: '未找到 opencode.db：请选择 OpenCode 数据目录或数据库文件' }],
    }
  }

  let db
  try {
    db = await openDatabase(file)
  } catch (error) {
    return {
      sessions: [],
      root: file,
      files: 0,
      unreadable: [{ path: file, message: '无法只读打开 OpenCode 数据库：' + String((error && error.message) || error).slice(0, 160) }],
    }
  }

  let sessions = []
  try {
    sessions = db.prepare(`
      SELECT id, COALESCE(parent_id, '') AS parentId, COALESCE(directory, '') AS cwd,
             COALESCE(title, '') AS title
      FROM session_v2
    `).all()
  } catch (error) {
    db.close()
    return { sessions: [], root: file, files: 0, unreadable: [{ path: file, message: '读取 OpenCode 会话表失败：' + String((error && error.message) || error).slice(0, 160) }] }
  }

  let bySession
  try {
    bySession = db.prepare(`
      SELECT id, type, data, time_created
      FROM session_message
      WHERE session_id = ?
    `)
  } catch (error) {
    db.close()
    return { sessions: [], root: file, files: 0, unreadable: [{ path: file, message: '读取 OpenCode 消息表失败：' + String((error && error.message) || error).slice(0, 160) }] }
  }

  const out = []
  const unreadable = []
  for (const session of sessions) {
    if (options.humanOnly && session.parentId) continue
    try {
      const rows = bySession.all(session.id)
      if (rows.length === 0) continue
      const partsByMessage = partsOfSession(db, session.id)
      const turns = buildTurns(rows, partsByMessage, window)
      if (turns.length === 0) continue
      const firstRequest = turns.find((turn) => turn.requests.length > 0)
      out.push({
        id: 'opencode:' + session.id,
        source: 'opencode',
        title: String(session.title || '').trim() || (firstRequest ? clip(firstRequest.requests[0].text, 60) : 'OpenCode 会话'),
        cwd: String(session.cwd || ''),
        interactionOrigin: session.parentId ? 'agent' : 'human',
        turns,
      })
    } catch (error) {
      unreadable.push({ path: file + '#' + session.id, message: String((error && error.message) || error).slice(0, 160) })
    }
  }

  db.close()
  return { sessions: out, root: file, files: sessions.length, unreadable }
}
