/**
 * 飞书账号切换台 · 宿主半部
 *
 * 三件事：
 *  1) 把 /feishu-lab/feishu/* 转给本机 PowerShell 桥（Windows UI 自动化读写飞书客户端）
 *  2) /feishu-lab/report 收集客户端诊断，落到 $DSH_HOME/feishu-lab/diagnostics.jsonl
 *  3) 不碰飞书数据、不碰账号凭据，只做"点一下窗口"
 */
import { execFile } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @type {readonly string[]} */
export const inject = ['webServer']

const REPORT_ROUTE = '/feishu-lab/report'
const ACCOUNTS_ROUTE = '/feishu-lab/feishu/accounts'
const SWITCH_ROUTE = '/feishu-lab/feishu/switch'
const STATE_ROUTE = '/feishu-lab/feishu/state'

const BRIDGE = fileURLToPath(new URL('./tools/feishu-bridge.ps1', import.meta.url))

/**
 * 诊断文件的固定位置：$DSH_HOME/feishu-lab/diagnostics.jsonl。
 * 找不到 DSH_HOME 时退回 ~/.dsh，避免依赖当前工作目录。
 * @returns {string}
 */
function reportPath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'feishu-lab', 'diagnostics.jsonl')
}

/**
 * 跑一次桥脚本，返回它输出的那行 JSON。
 * @param {string[]} args
 * @returns {Promise<Record<string, unknown>>}
 */
function runBridge(args) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', BRIDGE, ...args],
      { timeout: 20000, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            error: 'bridge-failed',
            message: String((error && error.message) || error),
            stderr: String(stderr || '').slice(0, 400),
          })
          return
        }
        const text = String(stdout || '').trim()
        const line = text.split(/\r?\n/).filter(Boolean).pop() || ''
        try {
          // 桥脚本以 UTF-8 + base64 输出，避免 Windows 代码页把中文账号名弄成乱码。
          const json = line.startsWith('B64:') ? Buffer.from(line.slice(4), 'base64').toString('utf8') : line
          resolve(JSON.parse(json))
        } catch (_error) {
          resolve({ ok: false, error: 'bad-bridge-output', raw: text.slice(0, 400) })
        }
      },
    )
  })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) return ''
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'cache-control': 'no-store',
}

function send(res, status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, { ...CORS, 'content-type': 'application/json; charset=utf-8' })
  res.end(text)
}

async function handleReport(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, '')
  if (req.method !== 'POST') return send(res, 405, { ok: false })
  const body = await readBody(req)
  if (!body) return send(res, 400, { ok: false, error: 'empty' })
  try {
    const target = reportPath()
    await mkdir(dirname(target), { recursive: true })
    await appendFile(target, body + '\n', 'utf8')
    send(res, 204, '')
  } catch (error) {
    send(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
}

async function handleAccounts(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, '')
  const result = await runBridge(['-Action', 'scan'])
  send(res, 200, result)
}

async function handleSwitch(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, '')
  if (req.method !== 'POST') return send(res, 405, { ok: false })
  const body = await readBody(req)
  let payload = {}
  try {
    payload = body ? JSON.parse(body) : {}
  } catch (_error) {
    return send(res, 400, { ok: false, error: 'bad-json' })
  }
  const args = ['-Action', 'activate']
  if (typeof payload.name === 'string' && payload.name) args.push('-Name', payload.name)
  else if (Number.isInteger(payload.index)) args.push('-Index', String(payload.index))
  const result = await runBridge(args)
  send(res, 200, result)
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: REPORT_ROUTE, handler: handleReport }),
    'feishu-lab.report-route',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: ACCOUNTS_ROUTE, handler: handleAccounts }),
    'feishu-lab.accounts-route',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: SWITCH_ROUTE, handler: handleSwitch }),
    'feishu-lab.switch-route',
  )
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: STATE_ROUTE,
      handler: async (req, res) => {
        if (req.method === 'OPTIONS') return send(res, 204, '')
        send(res, 200, await runBridge(['-Action', 'state']))
      },
    }),
    'feishu-lab.state-route',
  )
}
