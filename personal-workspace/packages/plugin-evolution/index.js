/**
 * 自进化插件 · 宿主半部（第一阶段：输入、状态、方案、尝试记录）
 *
 * 刻意不做的：这一版不会自己改代码、不会自己发布。
 * 它负责的是"把要做的事变成可追踪的条目"，并把执行与验收留给受控的下一步：
 *  - 两个可直接编辑的文件是需求与问题入口，正文永远归用户；
 *  - 程序只在自己的 state/items.json 里记录状态、尝试与指纹，不改写正文；
 *  - 生成方案时把验收标准、允许修改范围、验证清单、回滚方式写清楚；
 *  - 同一事项自动尝试上限 2 次，超了就停在 blocked，等人处理。
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['webServer']

const VERSION = '0.2.0'
const MAX_ATTEMPTS = 2

/** 从插件目录往上找 pnpm-workspace.yaml，用来定位工具脚本；找不到就返回 null。 */
function findWorkspaceRoot(start) {
  let dir = start
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

const WORKSPACE_ROOT = findWorkspaceRoot(fileURLToPath(new URL('.', import.meta.url)))

/**
 * 定位当前 profile 目录。
 * 注意：宿主进程里没有 DSH_PROFILE_DIR（那是 shell 环境），所以按"哪个 profile 装了本地插件"来找。
 */
function findProfileDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const profilesDir = join(home, 'profiles')
  const candidates = []
  if (process.env.DSH_PROFILE) candidates.push(join(profilesDir, process.env.DSH_PROFILE))
  try {
    for (const name of readdirSync(profilesDir)) candidates.push(join(profilesDir, name))
  } catch (_error) {
    /* 没有 profiles 目录 */
  }
  for (const dir of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const names = Object.keys(pkg.dependencies || {})
      if (names.some((name) => name.startsWith('@local/'))) return dir
    } catch (_error) {
      /* 跳过不合法候选 */
    }
  }
  return null
}
const INPUTS = [
  { source: 'requirement', file: '优化需求.md', template: requirementTemplate() },
  { source: 'issue', file: '运行问题.md', template: issueTemplate() },
]

function requirementTemplate() {
  return [
    '# 优化需求',
    '',
    '每个需求用二级标题开头，正文写清目标与验收标准。程序只读取，不改写这个文件。',
    '',
    '## 示例：归档面板显示最近的失败项',
    '',
    '- 目标：状态页能看到最近 5 个失败文件',
    '- 验收：连续运行两次，失败项不消失；修复后重跑能补上',
    '- 允许修改范围：packages/plugin-archive',
    '',
  ].join('\n')
}

function issueTemplate() {
  return [
    '# 运行问题',
    '',
    '每个问题用二级标题开头，正文写现象、复现步骤和证据位置。',
    '',
    '## 示例：归档在锁定文件上反复失败',
    '',
    '- 现象：每次运行都有 1 条 EBUSY',
    '- 复现：打开某文件不共享，运行归档',
    '- 证据：archive/runs/<日期>/<runId>.json',
    '',
  ].join('\n')
}

function resolveConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const fallbackRoot = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'personal-workspace')
  const dataRoot = typeof cfg.dataRoot === 'string' && isAbsolute(cfg.dataRoot) ? resolve(cfg.dataRoot) : fallbackRoot
  return { dataRoot }
}

function layout(dataRoot) {
  const root = join(dataRoot, 'evolution')
  return {
    dataRoot,
    root,
    state: join(root, 'state', 'items.json'),
    plans: join(root, 'plans'),
    inputs: INPUTS.map((item) => ({ ...item, path: join(root, item.file) })),
  }
}

/** 稳定 ID：来源 + 标题，标题改了就是新条目，避免同一个 ID 对应不同需求。 */
function idOf(source, title) {
  return createHash('sha1').update(source + '|' + title.trim()).digest('hex').slice(0, 12)
}

function fingerprintOf(body) {
  return createHash('sha1').update(String(body || '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)
}

/** 解析 markdown：每个 `## ` 标题是一节，标题前的内容忽略。 */
function parseSections(text) {
  const lines = String(text).split(/\r?\n/)
  const sections = []
  let current = null
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match) {
      current = { title: match[1], body: [] }
      sections.push(current)
      continue
    }
    if (current) current.body.push(line)
  }
  return sections
    .map((section) => ({ title: section.title, body: section.body.join('\n').trim() }))
    .filter((section) => section.title.length > 0)
}

async function readState(p) {
  try {
    const parsed = JSON.parse(await readFile(p.state, 'utf8'))
    if (parsed && Array.isArray(parsed.items)) return parsed
  } catch (_error) {
    /* 首次运行 */
  }
  return { version: 1, items: [] }
}

async function writeState(p, state) {
  await mkdir(join(p.root, 'state'), { recursive: true })
  const tmp = p.state + '.tmp'
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  await rename(tmp, p.state)
}

async function ensureInputs(p) {
  await mkdir(p.root, { recursive: true })
  const created = []
  for (const input of p.inputs) {
    try {
      await readFile(input.path, 'utf8')
    } catch (_error) {
      await writeFile(input.path, input.template, 'utf8')
      created.push(input.file)
    }
  }
  return created
}

async function scan(p) {
  await ensureInputs(p)
  const state = await readState(p)
  const byId = new Map(state.items.map((item) => [item.id, item]))
  const seen = new Set()
  const added = []
  const updated = []

  for (const input of p.inputs) {
    const text = await readFile(input.path, 'utf8').catch(() => '')
    for (const section of parseSections(text)) {
      const id = idOf(input.source, section.title)
      const fingerprint = fingerprintOf(section.body)
      seen.add(id)
      const existing = byId.get(id)
      if (!existing) {
        const item = {
          id,
          source: input.source,
          title: section.title,
          body: section.body,
          fingerprint,
          status: 'todo',
          attempts: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        byId.set(id, item)
        added.push(item)
        continue
      }
      if (existing.fingerprint !== fingerprint) {
        existing.body = section.body
        existing.fingerprint = fingerprint
        existing.updatedAt = new Date().toISOString()
        if (existing.status === 'done') existing.status = 'todo'
        updated.push(existing)
      }
    }
  }

  for (const item of byId.values()) {
    if (!seen.has(item.id) && item.status !== 'removed') {
      item.status = 'removed'
      item.updatedAt = new Date().toISOString()
    }
    if (seen.has(item.id) && item.status === 'removed') {
      item.status = 'todo'
      item.updatedAt = new Date().toISOString()
    }
  }

  const next = { version: 1, items: [...byId.values()], scannedAt: new Date().toISOString() }
  await writeState(p, next)
  return { ok: true, items: next.items, added: added.length, updated: updated.length, total: next.items.length }
}

function planText(item, workspace, dataRoot) {
  return [
    `# 方案：${item.title}`,
    '',
    `- 条目 ID：\`${item.id}\``,
    `- 来源：${item.source === 'requirement' ? '优化需求.md' : '运行问题.md'}`,
    `- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 自动尝试上限：${MAX_ATTEMPTS} 次`,
    '',
    '## 原文',
    '',
    item.body || '（无正文）',
    '',
    '## 目标与验收',
    '',
    '- 目标：（待补充：用一句话写清改完之后的可见行为）',
    '- 验收：（待补充：写成可以跑的检查，例如"连续运行两次无重复副本"）',
    '',
    '## 允许修改范围',
    '',
    '- 只允许改 `personal-workspace/packages/<目标插件>/`，不得改宿主、不得改本插件。',
    '- 不得删除或跳过验收项；不得把失败状态改成成功。',
    '',
    '## 执行步骤（供编码执行器）',
    '',
    '1. 建隔离候选（避免宿主 HMR 在编辑中途重载半成品）：',
    '',
    '   ```powershell',
    '   node tools/release/candidate.mjs create --workspace "' + String(workspace || '<workspace>') + '" --data "' + String(dataRoot || '<数据根>') + '" --package <包名> --id ' + item.id,
    '   ```',
    '',
    '2. 只在候选目录里改，做满足验收的最小改动。',
    '3. 应用回工作区：',
    '',
    '   ```powershell',
    '   node tools/release/candidate.mjs apply --workspace "' + String(workspace || '<workspace>') + '" --data "' + String(dataRoot || '<数据根>') + '" --candidate <候选名>',
    '   ```',
    '',
    '4. 跑确定性验证（包能否装、声明是否齐全、语法是否通过）：',
    '',
    '   ```powershell',
    '   node tools/verify/verify.mjs --workspace "' + String(workspace || '<workspace>') + '"',
    '   ```',
    '',
    '5. 跑端到端冒烟（四个插件的真实接口是否还认人）：',
    '',
    '   ```powershell',
    '   node tools/verify/smoke.mjs --base $env:DSH_WEB_URL',
    '   ```',
    '',
    '6. 在本面板点「记录成功/失败」，把验证输出与证据位置写进尝试记录。',
    '',
    '## 验证清单',
    '',
    '- [ ] 构建通过',
    '- [ ] 相关测试通过',
    '- [ ] 插件可装卸（装、停用、卸载各一次）',
    '- [ ] 关键回归：其它三个插件仍可正常打开',
    '',
    '## 回滚',
    '',
    '- 代码：`node tools/recovery/recover.mjs restore --profile <profile> --data <data> --from <backupId>`',
    '- 或直接用上一稳定版本的插件包覆盖安装。',
    '- 回滚不得删除升级期间产生的用户文档与日报。',
    '',
    '## 结果记录',
    '',
    '（每次尝试后在这里追加：做了什么、验证输出、失败原因）',
    '',
  ].join('\n')
}

async function plan(p, id) {
  const state = await readState(p)
  const item = state.items.find((entry) => entry.id === id)
  if (!item) return { ok: false, error: 'item-not-found' }
  await mkdir(p.plans, { recursive: true })
  const path = join(p.plans, `${id}.md`)
  await writeFile(path, planText(item, WORKSPACE_ROOT, p.dataRoot), 'utf8')
  if (item.status === 'todo' || item.status === 'removed') item.status = 'planned'
  item.planPath = path
  item.updatedAt = new Date().toISOString()
  await writeState(p, state)
  return { ok: true, item, planPath: path }
}

/**
 * 生成发布记录：把当前 profile 状态固化成 manifest，并记进条目。
 * 只记录，不安装、不重启——安装动作由人（或受控执行器）显式执行。
 */
async function release(p, id) {
  const state = await readState(p)
  const item = state.items.find((entry) => entry.id === id)
  if (!item) return { ok: false, error: 'item-not-found' }
  if (item.attempts.filter((entry) => entry.outcome === 'success').length === 0) {
    return { ok: false, error: 'no-successful-attempt' }
  }
  if (!WORKSPACE_ROOT) return { ok: false, error: 'workspace-not-found' }
  const profile = findProfileDir()
  if (!profile) return { ok: false, error: 'profile-not-found' }
  const script = join(WORKSPACE_ROOT, 'tools', 'release', 'manifest.mjs')
  if (!existsSync(script)) return { ok: false, error: 'manifest-script-missing' }

  const run = await new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [script, '--profile', profile, '--data', p.dataRoot],
      { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolvePromise({ error, stdout: String(stdout || '') }),
    )
  })
  if (run.error) return { ok: false, error: 'manifest-failed', message: String(run.error.message || run.error) }

  const manifestPath = join(p.dataRoot, 'release', 'manifest.json')
  let manifest = null
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (_error) {
    manifest = null
  }
  const at = new Date().toISOString()
  if (!Array.isArray(item.releases)) item.releases = []
  item.releases.push({
    at,
    manifestPath,
    host: manifest && manifest.host ? manifest.host.desktopVersion : 'unknown',
    dataVersion: manifest && manifest.data ? manifest.data.version : null,
    plugins: manifest && Array.isArray(manifest.plugins)
      ? manifest.plugins.map((entry) => entry.name + '@' + (entry.version || '?'))
      : [],
  })
  item.releasedAt = at
  item.updatedAt = at
  await writeState(p, state)
  return { ok: true, item, manifestPath, manifest }
}

async function attempt(p, id, outcome, note) {  if (outcome !== 'success' && outcome !== 'failure') return { ok: false, error: 'bad-outcome' }
  const state = await readState(p)
  const item = state.items.find((entry) => entry.id === id)
  if (!item) return { ok: false, error: 'item-not-found' }
  if (item.status === 'done') return { ok: false, error: 'already-done' }
  const failures = item.attempts.filter((entry) => entry.outcome === 'failure').length
  if (failures >= MAX_ATTEMPTS && outcome === 'failure') {
    item.status = 'blocked'
    item.updatedAt = new Date().toISOString()
    await writeState(p, state)
    return { ok: false, error: 'attempts-exhausted', item }
  }
  item.attempts.push({ at: new Date().toISOString(), outcome, note: String(note || '').slice(0, 1000) })
  if (outcome === 'success') item.status = 'done'
  else if (failures + 1 >= MAX_ATTEMPTS) item.status = 'blocked'
  else item.status = 'attempting'
  item.updatedAt = new Date().toISOString()
  await writeState(p, state)
  return { ok: true, item }
}

async function status(p) {
  const state = await readState(p)
  const counts = { todo: 0, planned: 0, attempting: 0, blocked: 0, done: 0, removed: 0 }
  for (const item of state.items) counts[item.status] = (counts[item.status] || 0) + 1
  return {
    ok: true,
    version: VERSION,
    dataRoot: p.dataRoot,
    root: p.root,
    inputs: p.inputs.map((input) => ({ file: input.file, path: input.path })),
    counts,
    items: state.items
      .filter((item) => item.status !== 'removed')
      .sort((a, b) => (a.status === 'blocked' ? -1 : 0) - (b.status === 'blocked' ? -1 : 0)),
    maxAttempts: MAX_ATTEMPTS,
    scannedAt: state.scannedAt || null,
    executor: 'not-implemented',
  }
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'cache-control': 'no-store',
}

function send(res, code, body) {
  res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trim()
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  const p = layout(cfg.dataRoot)

  ensureInputs(p).catch(() => {})

  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path, handler }),
    'evolution.' + path.replace(/\//g, '-').slice(1),
  )

  route('/evolution/status', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    try {
      send(res, 200, await status(p))
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })

  route('/evolution/scan', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    try {
      send(res, 200, await scan(p))
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })

  route('/evolution/plan', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    const body = await readBody(req)
    let parsed = {}
    try {
      parsed = body ? JSON.parse(body) : {}
    } catch (_error) {
      return send(res, 400, { ok: false, error: 'bad-json' })
    }
    try {
      send(res, 200, await plan(p, String(parsed.id || '')))
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })

  route('/evolution/attempt', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    const body = await readBody(req)
    let parsed = {}
    try {
      parsed = body ? JSON.parse(body) : {}
    } catch (_error) {
      return send(res, 400, { ok: false, error: 'bad-json' })
    }
    try {
      send(res, 200, await attempt(p, String(parsed.id || ''), String(parsed.outcome || ''), parsed.note))
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })

  // 确定性验证：装得上、声明齐全、语法过、资源在。放在方案与尝试之间当客观门槛。
  route('/evolution/verify', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    if (!WORKSPACE_ROOT) return send(res, 200, { ok: false, error: 'workspace-not-found' })
    const script = join(WORKSPACE_ROOT, 'tools', 'verify', 'verify.mjs')
    if (!existsSync(script)) return send(res, 200, { ok: false, error: 'verify-script-missing', path: script })
    execFile(
      process.execPath,
      [script, '--workspace', WORKSPACE_ROOT, '--json'],
      { timeout: 120000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        try {
          const parsed = JSON.parse(String(stdout || ''))
          send(res, 200, parsed)
        } catch (_ignored) {
          send(res, 200, {
            ok: false,
            error: 'verify-failed',
            message: String((error && error.message) || 'no output'),
            raw: String(stdout || '').slice(0, 400),
          })
        }
      },
    )
  })

  // 发布记录：只在已有成功尝试后允许，生成 manifest 并写进条目；不安装、不重启。
  route('/evolution/release', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    const body = await readBody(req)
    let parsed = {}
    try {
      parsed = body ? JSON.parse(body) : {}
    } catch (_error) {
      return send(res, 400, { ok: false, error: 'bad-json' })
    }
    try {
      send(res, 200, await release(p, String(parsed.id || '')))
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) })
    }
  })
}
