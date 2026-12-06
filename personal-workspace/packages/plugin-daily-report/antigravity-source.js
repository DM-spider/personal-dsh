/**
 * Antigravity 会话来源适配器（只读）
 *
 * 位置：~/.gemini/antigravity/conversation_summaries.db（App）
 *       ~/.gemini/antigravity-cli/conversation_summaries.db（CLI）
 *   conversation_summaries —— 会话索引：title、preview、workspace_uris、last_modified_time、parent_conversation_id
 *   conversations_fts      —— 检索索引：按 chunk 存 user_body / agent_body，带 chunk 时间
 *
 * Antigravity 把对话正文存成 protobuf 文件，没有公开 schema；报告只读它自己的索引库：
 * FTS 里的 user_body / agent_body 就是可读正文，workspace_uris 提供会话的项目目录（cwd）。
 * 没有 FTS 正文时退回 preview（至少能拿到会话主题），拿不到时间的会话直接跳过。
 *
 * 只读打开，Antigravity 正在运行时也能读。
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
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    if (value === 0) return null
    return value < 1e11 ? value * 1000 : value
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const timestamp = BigInt(value.trim())
    if (timestamp >= 100_000_000_000_000_000n) return Number(timestamp / 1_000_000n)
    if (timestamp >= 100_000_000_000_000n) return Number(timestamp / 1_000n)
    return msOf(Number(timestamp))
  }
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

function pathOfUri(value) {
  let text = String(value || '').trim()
  if (!text) return ''
  if (text.startsWith('file://')) {
    try {
      text = decodeURIComponent(new URL(text).pathname)
    } catch (_error) {
      text = text.replace(/^file:\/\//, '')
    }
  }
  return text
}

/** workspace_uris 可能是 JSON 数组、换行或逗号分隔的 URI；取第一个可用目录。 */
function workspaceOf(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  const parsed = parseJson(value)
  const list = Array.isArray(parsed) ? parsed : value.split(/[\n,]+/)
  for (const item of list) {
    const path = pathOfUri(item)
    if (path) return path
  }
  return ''
}

/**
 * 把来源路径收成 conversation_summaries.db：允许直接选库文件，也允许选 App / CLI 的数据目录。
 * @param {string} path
 * @returns {Promise<string|null>}
 */
export async function resolveAntigravityDatabase(path) {
  if (!path || !isAbsolute(path)) return null
  const info = await stat(path).catch(() => null)
  if (!info) return null
  if (info.isFile()) return /conversation_summaries\.db$/i.test(path) ? path : null
  if (!info.isDirectory()) return null
  const file = join(path, 'conversation_summaries.db')
  return existsSync(file) ? file : null
}

async function openDatabase(file) {
  // node:sqlite 只在较新的运行时里有；缺了就把来源标成不可读，不影响其他来源。
  const { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(file, { readOnly: true })
}

function turnsOf(rows, fallbackAt, window) {
  const turns = []
  for (const row of rows) {
    const user = String(row.user_body || '').trim()
    const agent = String(row.agent_body || '').trim()
    if (!user && !agent) continue
    const at = msOf(row.last_step_created_at) ?? fallbackAt
    if (at === null || at < window.start || at >= window.end) continue
    const turn = newTurn(at)
    const seq = String(row.conversation_id || '') + ':' + String(row.chunk_index ?? '')
    if (user) turn.requests.push({ text: clip(user, 500), seq, at })
    if (agent) {
      turn.results.push({ text: clipHeadTail(agent, 600), seq })
      turn.endKind = 'completed'
      turn.endedAt = at
    }
    turns.push(turn)
  }
  return turns.slice(0, MAX_TURNS)
}

/** 没有 FTS 正文时，用 preview 至少保留会话主题。 */
function previewTurn(preview, at) {
  const text = String(preview || '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  const turn = newTurn(at)
  turn.requests.push({ text: clip(text, 500), seq: null, at })
  return turn
}

/**
 * 收集一个时间窗内的 Antigravity 会话。
 * @param {{root:string, start:number, end:number, humanOnly?:boolean}} options
 */
export async function collectAntigravityRange(options) {
  const { root, start, end } = options
  const window = { start, end }
  const file = await resolveAntigravityDatabase(root)
  if (!file) {
    return {
      sessions: [],
      root,
      files: 0,
      unreadable: [{ path: root, message: '未找到 conversation_summaries.db：请选择 Antigravity 数据目录或数据库文件' }],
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
      unreadable: [{ path: file, message: '无法只读打开 Antigravity 数据库：' + String((error && error.message) || error).slice(0, 160) }],
    }
  }

  let rows = []
  try {
    rows = db.prepare(`
      SELECT conversation_id AS id, COALESCE(title, '') AS title, COALESCE(preview, '') AS preview,
             CAST(last_modified_time AS TEXT) AS modifiedAt, CAST(last_user_input_time AS TEXT) AS lastInputAt,
             COALESCE(workspace_uris, '') AS workspaceUris, COALESCE(parent_conversation_id, '') AS parentId
      FROM conversation_summaries
    `).all()
  } catch (error) {
    db.close()
    return { sessions: [], root: file, files: 0, unreadable: [{ path: file, message: '读取 Antigravity 会话表失败：' + String((error && error.message) || error).slice(0, 160) }] }
  }

  let byConversation = null
  try {
    byConversation = db.prepare(`
      SELECT conversation_id, chunk_index, user_body, agent_body,
             CAST(last_step_created_at AS TEXT) AS last_step_created_at
      FROM conversations_fts
      WHERE conversation_id = ?
      ORDER BY chunk_index
    `)
  } catch (_error) {
    // 旧库可能没有 FTS 表：只用 preview 兜底。
    byConversation = null
  }

  const sessions = []
  const unreadable = []
  for (const row of rows) {
    try {
      const at = msOf(row.modifiedAt) ?? msOf(row.lastInputAt)
      if (at === null) continue
      if (options.humanOnly && row.parentId) continue
      let turns = []
      if (byConversation) {
        let chunks = []
        try {
          chunks = byConversation.all(row.id)
        } catch (error) {
          unreadable.push({ path: file + '#' + row.id, message: '读取 Antigravity 会话正文失败：' + String(error?.message || error).slice(0, 160) })
        }
        turns = turnsOf(chunks, at, window)
      }
      if (turns.length === 0) {
        if (at < window.start || at >= window.end) continue
        const fallback = previewTurn(row.preview, at)
        if (fallback) turns = [fallback]
      }
      if (turns.length === 0) continue
      sessions.push({
        id: 'antigravity:' + row.id,
        source: 'antigravity',
        title: String(row.title || '').trim() || (turns[0].requests[0] ? clip(turns[0].requests[0].text, 60) : 'Antigravity 会话'),
        cwd: workspaceOf(row.workspaceUris),
        interactionOrigin: row.parentId ? 'agent' : 'human',
        turns,
      })
    } catch (error) {
      unreadable.push({ path: file + '#' + row.id, message: String((error && error.message) || error).slice(0, 160) })
    }
  }

  db.close()
  return { sessions, root: file, files: rows.length, unreadable }
}
