/**
 * Claude Code 会话来源适配器（只读）
 *
 * 位置：~/.claude/projects/<项目目录>/<sessionId>.jsonl
 * 每行一个事件：{ type, message, timestamp, cwd, sessionId, isSidechain, ... }
 *   type=user      message.content 里是 text（真实请求）或 tool_result（工具回执）
 *   type=assistant message.content 里是 text（结论）或 tool_use（工具调用）
 *   type=attachment / queue-operation / summary 不是工作内容，跳过
 *   isSidechain=true 是子代理内部轮次，不算用户的工作
 *
 * 轮次边界：一条带 text 的 user 消息开一轮；assistant 消息里没有 tool_use 时视为这一轮说完。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_TURNS = 400

export function clip(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(0, max) + '…' : value
}

function isoToMs(value) {
  const time = Date.parse(String(value || ''))
  return Number.isFinite(time) ? time : null
}

function blocksOf(payload) {
  const message = payload && payload.message
  return Array.isArray(message && message.content) ? message.content : []
}

function textOfBlocks(blocks) {
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** Claude 会把 IDE 上下文、命令回显包成标签写进用户消息，不算请求。 */
function cleanUserText(text) {
  return String(text || '')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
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
  return { index, startedAt: at, endedAt: null, endKind: null, requests: [], actions: [], results: [], errors: [] }
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * 解析一个会话文件的全文；窗口内没有事件就返回 null。
 * @param {string} text
 * @param {string} path
 * @param {{start:number,end:number}} window
 */
function parseSessionText(text, path, window) {
  const turns = []
  let current = null
  let sessionId = ''
  let cwd = ''
  let firstAt = null
  const products = new Map()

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
    if (row.sessionId) sessionId = String(row.sessionId)
    if (row.cwd) cwd = String(row.cwd)
    if (firstAt === null) firstAt = at
    if (row.isSidechain === true) continue
    if (at < window.start || at >= window.end) continue

    const blocks = blocksOf(row)
    if (blocks.length === 0) continue

    if (row.type === 'user') {
      const requestText = cleanUserText(textOfBlocks(blocks))
      if (requestText) {
        current = newTurn(at, turns.length + 1)
        current.requests.push({ text: clip(requestText, 500), seq: row.uuid || null, at })
        turns.push(current)
        continue
      }
      const turn = ensure(at)
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result') continue
        if (!block.is_error) continue
        const content = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.filter((item) => item && typeof item.text === 'string').map((item) => item.text).join('\n')
            : ''
        turn.errors.push({ tool: '', callId: block.tool_use_id || '', message: clip(content, 220), seq: row.uuid || null, at })
      }
      continue
    }

    if (row.type !== 'assistant') continue
    const turn = ensure(at)
    const body = textOfBlocks(blocks)
    const toolUses = blocks.filter((block) => block && block.type === 'tool_use')
    if (body) turn.results.push({ text: clip(body, 600), seq: row.uuid || null })
    for (const block of toolUses) {
      const name = String(block.name || '')
      const args = block.input && typeof block.input === 'object' ? block.input : {}
      turn.actions.push({ name, args, callId: block.id || '' })
      if (WRITE_TOOLS.has(name) && typeof args.file_path === 'string') {
        products.set(args.file_path, (products.get(args.file_path) || 0) + 1)
      }
    }
    // 没有工具调用 = 这一轮说完了。
    if (toolUses.length === 0) {
      turn.endKind = 'completed'
      turn.endedAt = at
    }
  }

  // 工具回执的错误只带 tool_use_id，用调用表补上工具名。
  const names = new Map()
  for (const turn of turns) for (const action of turn.actions) if (action.callId) names.set(action.callId, action.name)
  for (const turn of turns) {
    for (const error of turn.errors) {
      if (!error.tool && error.callId && names.has(error.callId)) error.tool = names.get(error.callId)
      delete error.callId
    }
  }

  const kept = turns
    .filter((turn) => turn.requests.length > 0 || turn.actions.length > 0 || turn.results.length > 0 || turn.endKind)
    .slice(0, MAX_TURNS)
  if (kept.length === 0) return null

  const firstRequest = kept.find((turn) => turn.requests.length > 0)
  const title = firstRequest
    ? clip(firstRequest.requests[0].text, 60)
    : cwd.split(/[\\/]/).filter(Boolean).pop() || 'Claude Code 会话'

  return {
    id: 'claude:' + (sessionId || path),
    source: 'claude',
    title,
    cwd,
    createdAt: firstAt,
    turns: kept,
    stats: statsOf(kept),
    products: [...products.entries()].map(([path, times]) => ({ path, times })),
    firstAt: kept[0].startedAt,
    lastAt: Math.max(...kept.map((turn) => turn.endedAt || turn.startedAt)),
  }
}

/** 文件首尾时间戳就能判定整段在窗口外时，跳过完整解析。 */
function outsideWindow(text, window) {
  const first = /"timestamp"\s*:\s*"([^"]+)"/.exec(text)
  if (first) {
    const at = Date.parse(first[1])
    if (Number.isFinite(at) && at >= window.end) return true
  }
  const tail = text.slice(-4000)
  const stamps = [...tail.matchAll(/"timestamp"\s*:\s*"([^"]+)"/g)]
  if (stamps.length > 0) {
    const at = Date.parse(stamps[stamps.length - 1][1])
    if (Number.isFinite(at) && at < window.start) return true
  }
  return false
}

/**
 * 收集一个时间窗内的 Claude Code 会话。
 * @param {{root:string, start:number, end:number, maxFiles?:number}} options
 */
export async function collectClaudeRange(options) {
  const { root, start, end } = options
  const limit = options.maxFiles || 400
  const window = { start, end }
  const sessions = []
  let scanned = 0
  let files = 0
  const unreadable = []

  let projects = []
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (_error) {
    return { sessions: [], root, files: 0, scanned: 0, unreadable: [{ path: root, message: '目录不可读' }] }
  }

  const candidates = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const dir = join(root, project.name)
    let entries = []
    try {
      entries = await readdir(dir)
    } catch (_error) {
      continue
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue
      const file = join(dir, name)
      const info = await stat(file).catch(() => null)
      if (!info) continue
      candidates.push({ file, mtime: info.mtimeMs })
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  files = candidates.length

  for (const candidate of candidates) {
    if (scanned >= limit) break
    let text = ''
    try {
      text = await readFile(candidate.file, 'utf8')
    } catch (error) {
      unreadable.push({ path: candidate.file, message: String((error && error.message) || error).slice(0, 160) })
      continue
    }
    if (outsideWindow(text, window)) continue
    scanned += 1
    const session = parseSessionText(text, candidate.file, window)
    if (session) sessions.push(session)
  }

  return { sessions, root, files, scanned, unreadable }
}
