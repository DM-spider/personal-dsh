/**
 * Alma 会话来源适配器（只读）
 *
 * 位置：~/Library/Application Support/alma/chat_threads.db（SQLite）
 *   chat_threads  —— 会话：title、workspace_id、metadata.activePath（当前分支）、parent_thread_id（子代理线程）
 *   workspaces    —— 项目目录：path，会话的 cwd 就来自这里
 *   chat_messages —— 消息：message 字段是 JSON（role + parts[]），timestamp 是 UTC ISO 字符串
 *
 * parts 的类型：text（正文）、reasoning（思考，跳过）、step-start（分段标记，跳过）、
 * tool-<Name>（工具调用，state=output-available / output-error）。
 *
 * 轮次：一条带 text 的 user 消息开一轮；assistant 的 text 记结论，tool-<Name> 记动作与报错；
 * 下一条 user 消息到来时，把上一轮记为 completed。只读打开，WAL 模式也不写库。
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

function isoToMs(value) {
  const time = Date.parse(String(value || ''))
  return Number.isFinite(time) ? time : null
}

function parseJson(value) {
  if (!value || typeof value !== 'string') return null
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

/** Alma 用字符串 "None" 表示空值。 */
function emptyId(value) {
  const text = String(value || '').trim()
  return !text || text === 'None' ? '' : text
}

function newTurn(at) {
  return { startedAt: at, endedAt: null, endKind: null, requests: [], actions: [], results: [], errors: [] }
}

/** 只有真正得到结论的轮次才算完成；还在跑或只有工具调用的，留空表示未完成。 */
function closeTurn(turn, at) {
  if (!turn || !turn.results.length) return
  turn.endKind = 'completed'
  turn.endedAt = at
}

function textOf(parts) {
  return parts
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

function errorTextOf(part) {
  if (typeof part.errorText === 'string' && part.errorText.trim()) return part.errorText
  const output = part.output
  if (typeof output === 'string') return output
  if (output && typeof output === 'object') {
    for (const key of ['stderr', 'error', 'message', 'content']) {
      const value = output[key]
      if (typeof value === 'string' && value.trim()) return value
    }
    try {
      return JSON.stringify(output)
    } catch (_error) {
      return ''
    }
  }
  return ''
}

/**
 * 把来源路径收成 chat_threads.db：允许直接选库文件，也允许选 Alma 的数据目录。
 * @param {string} path
 * @returns {Promise<string|null>}
 */
export async function resolveAlmaDatabase(path) {
  if (!path || !isAbsolute(path)) return null
  const info = await stat(path).catch(() => null)
  if (!info) return null
  if (info.isFile()) return /chat_threads\.db$/i.test(path) ? path : null
  if (!info.isDirectory()) return null
  const file = join(path, 'chat_threads.db')
  return existsSync(file) ? file : null
}

async function openDatabase(file) {
  // 运行时不同，node:sqlite 的可用性也不同：动态引入，缺了就当作来源不可读，别拖垮整个插件。
  const { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(file, { readOnly: true })
}

function buildTurns(rows, window, activePath) {
  const turns = []
  let current = null
  let lastAt = 0
  // 时间戳统一按解析结果排序，不依赖数据库里的字符串格式。
  const ordered = rows
    .map((row) => ({ row, at: isoToMs(row.at) }))
    .filter((item) => item.at !== null && item.at >= window.start && item.at < window.end)
    .sort((left, right) => left.at - right.at)

  for (const { row, at } of ordered) {
    if (activePath && !activePath.has(row.slotId)) continue
    const payload = parseJson(row.body)
    if (!payload) continue
    const parts = Array.isArray(payload.parts) ? payload.parts : []
    const text = textOf(parts)

    if (payload.role === 'user') {
      if (!text) continue
      if (current) closeTurn(current, lastAt)
      current = newTurn(at)
      current.requests.push({ text: clip(text, 500), seq: row.slotId || null, at })
      turns.push(current)
      lastAt = at
      continue
    }

    if (payload.role !== 'assistant') continue
    if (!current) {
      current = newTurn(at)
      turns.push(current)
    }
    if (text) {
      current.results.push({ text: clipHeadTail(text, 600), seq: row.slotId || null })
      lastAt = at
    }
    for (const part of parts) {
      const type = String((part && part.type) || '')
      if (!type.startsWith('tool-')) continue
      const name = type.slice(5) || 'tool'
      current.actions.push({
        name,
        args: part.input && typeof part.input === 'object' ? part.input : {},
        callId: part.toolCallId || '',
      })
      if (part.state === 'output-error' || part.errorText) {
        current.errors.push({ tool: name, message: clip(errorTextOf(part), 220), seq: part.toolCallId || null, at })
      }
      lastAt = at
    }
  }

  closeTurn(current, lastAt)
  return turns
    .filter((turn) => turn.requests.length > 0 || turn.actions.length > 0 || turn.results.length > 0 || turn.endKind)
    .slice(0, MAX_TURNS)
}

function sessionOf(thread, rows, window) {
  const metadata = parseJson(thread.metadata) || {}
  const branch = Array.isArray(metadata.activePath) ? metadata.activePath.filter((item) => typeof item === 'string' && item) : []
  const activePath = branch.length ? new Set(branch) : null
  const turns = buildTurns(rows, window, activePath)
  if (turns.length === 0) return null

  const firstRequest = turns.find((turn) => turn.requests.length > 0)
  const title = String(thread.title || '').trim() || (firstRequest ? clip(firstRequest.requests[0].text, 60) : 'Alma 会话')
  return {
    id: 'alma:' + thread.id,
    source: 'alma',
    title,
    cwd: emptyId(thread.cwd),
    interactionOrigin: emptyId(thread.parentId) ? 'agent' : 'human',
    turns,
  }
}

/**
 * 收集一个时间窗内的 Alma 会话。
 * @param {{root:string, start:number, end:number, humanOnly?:boolean}} options
 */
export async function collectAlmaRange(options) {
  const { root, start, end } = options
  const window = { start, end }
  const file = await resolveAlmaDatabase(root)
  if (!file) {
    return {
      sessions: [],
      root,
      files: 0,
      unreadable: [{ path: root, message: '未找到 chat_threads.db：请选择 Alma 数据目录或数据库文件' }],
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
      unreadable: [{ path: file, message: '无法只读打开 Alma 数据库：' + String((error && error.message) || error).slice(0, 160) }],
    }
  }

  const sessions = []
  const unreadable = []
  let threads = []
  try {
    threads = db.prepare(`
      SELECT t.id AS id, t.title AS title, COALESCE(w.path, '') AS cwd,
             t.metadata AS metadata, COALESCE(t.parent_thread_id, '') AS parentId
      FROM chat_threads t
      LEFT JOIN workspaces w ON w.id = t.workspace_id
    `).all()
  } catch (error) {
    db.close()
    return { sessions: [], root: file, files: 0, unreadable: [{ path: file, message: '读取 Alma 会话表失败：' + String((error && error.message) || error).slice(0, 160) }] }
  }

  let byThread
  try {
    byThread = db.prepare(`
      SELECT slot_id AS slotId, message AS body, timestamp AS at
      FROM chat_messages
      WHERE thread_id = ?
    `)
  } catch (error) {
    db.close()
    return { sessions: [], root: file, files: 0, unreadable: [{ path: file, message: '读取 Alma 消息表失败：' + String((error && error.message) || error).slice(0, 160) }] }
  }

  for (const thread of threads) {
    if (options.humanOnly && emptyId(thread.parentId)) continue
    try {
      const rows = byThread.all(thread.id)
      if (rows.length === 0) continue
      const session = sessionOf(thread, rows, window)
      if (session) sessions.push(session)
    } catch (error) {
      unreadable.push({ path: file + '#' + thread.id, message: String((error && error.message) || error).slice(0, 160) })
    }
  }

  db.close()
  return { sessions, root: file, files: threads.length, unreadable }
}
