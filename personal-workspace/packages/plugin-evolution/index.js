/**
 * 改进插件：项目问题卡片与 AI 使用复盘。
 * 每个问题、每次复盘都独立落盘，面板只负责记录和展示。
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

export const inject = ['webServer']

const VERSION = '0.3.6'
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_IMAGES = 6
const MAX_BODY_BYTES = 20 * 1024 * 1024
const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const CARD_META_START = '<!-- pdsh-evolution-card\n'
const CARD_META_END = '\n-->'
const CARD_INFO_START = '<!-- pdsh-evolution-info -->'
const CARD_INFO_END = '<!-- /pdsh-evolution-info -->'
const CARD_IMAGES_START = '<!-- pdsh-evolution-screenshots -->'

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
    settings: join(root, 'config.json'),
    issues: join(root, 'issues'),
    legacyState: join(root, 'state', 'items.json'),
  }
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

async function saveJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.tmp'
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  await rename(temp, path)
}

function markdownTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? String(value || '')
    : date.toLocaleString('zh-CN', { hour12: false })
}

function markdownAlt(value) {
  return String(value || '截图').replace(/\\/g, '\\\\').replace(/\]/g, '\\]').replace(/\s+/g, ' ')
}

function renderCardMarkdown(card) {
  const attachments = Array.isArray(card.attachments) ? card.attachments : []
  const metadata = {
    id: card.id,
    area: card.area || '',
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    attachments,
    ...(card.migratedFrom ? { migratedFrom: card.migratedFrom } : {}),
  }
  const lines = [
    '<!-- pdsh-evolution-card',
    JSON.stringify(metadata, null, 2),
    '-->',
    '',
    '# ' + card.title,
    '',
    CARD_INFO_START,
    '- 项目或板块：' + (card.area || ''),
    '- 记录时间：' + markdownTime(card.createdAt),
    CARD_INFO_END,
    '',
    card.body || '',
  ]
  if (attachments.length) {
    lines.push(
      '',
      CARD_IMAGES_START,
      '## 截图',
      '',
      ...attachments.map(attachment => `![${markdownAlt(attachment.name)}](images/${attachment.file})`),
    )
  }
  return lines.join('\n') + '\n'
}

function parseCardMarkdown(text, id) {
  const source = String(text || '').replace(/\r\n?/g, '\n')
  if (!source.startsWith(CARD_META_START)) throw new Error('卡片元数据缺失')
  const metadataEnd = source.indexOf(CARD_META_END, CARD_META_START.length)
  if (metadataEnd < 0) throw new Error('卡片元数据不完整')
  let metadata
  try {
    metadata = JSON.parse(source.slice(CARD_META_START.length, metadataEnd))
  } catch (_error) {
    throw new Error('卡片元数据格式不正确')
  }
  if (!metadata || typeof metadata !== 'object') throw new Error('卡片元数据格式不正确')

  let content = source.slice(metadataEnd + CARD_META_END.length).trimStart()
  const titleLine = /^# ([^\n]*)(?:\n|$)/.exec(content)
  if (!titleLine || !titleLine[1].trim()) throw new Error('卡片标题缺失')
  const title = titleLine[1].trim()
  content = content.slice(titleLine[0].length).trimStart()

  let info = ''
  if (content.startsWith(CARD_INFO_START)) {
    const infoEnd = content.indexOf(CARD_INFO_END)
    if (infoEnd >= 0) {
      info = content.slice(CARD_INFO_START.length, infoEnd)
      content = content.slice(infoEnd + CARD_INFO_END.length).trimStart()
    }
  }
  const imagesStart = content.indexOf(CARD_IMAGES_START)
  const body = (imagesStart >= 0 ? content.slice(0, imagesStart) : content).trim()
  const attachments = Array.isArray(metadata.attachments)
    ? metadata.attachments
      .filter(attachment => attachment && IMAGE_TYPES[attachment.mime] && typeof attachment.file === 'string')
      .map(attachment => ({
        id: cleanText(attachment.id, 80),
        name: cleanFileName(attachment.name),
        mime: attachment.mime,
        size: Number(attachment.size) || 0,
        file: cleanText(attachment.file, 120),
      }))
    : []

  return {
    id,
    title,
    body,
    area: cleanText((/- 项目或板块：([^\n]*)/.exec(info) || [])[1] || metadata.area, 80),
    attachments,
    createdAt: String(metadata.createdAt || ''),
    updatedAt: String(metadata.updatedAt || metadata.createdAt || ''),
    ...(metadata.migratedFrom ? { migratedFrom: String(metadata.migratedFrom) } : {}),
  }
}

async function writeCard(root, card) {
  const path = cardPath(root, card.id)
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.tmp'
  await writeFile(temp, renderCardMarkdown(card), 'utf8')
  await rename(temp, path)
}

async function readCard(root, id) {
  try {
    return parseCardMarkdown(await readFile(cardPath(root, id), 'utf8'), id)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const legacy = await readJson(legacyCardPath(root, id), null)
  if (!legacy) return null
  if (legacy.id !== id) throw new Error('卡片格式不正确')
  const card = {
    id,
    title: cleanText(legacy.title, 160) || '未命名问题',
    body: cleanText(legacy.body, 6000),
    area: cleanText(legacy.area, 80),
    attachments: Array.isArray(legacy.attachments) ? legacy.attachments : [],
    createdAt: String(legacy.createdAt || ''),
    updatedAt: String(legacy.updatedAt || legacy.createdAt || ''),
    ...(legacy.migratedFrom ? { migratedFrom: String(legacy.migratedFrom) } : {}),
  }
  try {
    await writeCard(root, card)
    await rm(legacyCardPath(root, id), { force: true })
  } catch (_error) {}
  return card
}

function cleanText(value, limit) {
  return String(value || '').trim().slice(0, limit)
}

function cleanFileName(value) {
  return cleanText(value, 160)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    || '截图'
}

function cardPath(root, id) {
  return join(root, id, 'card.md')
}

function legacyCardPath(root, id) {
  return join(root, id, 'card.json')
}

function attachmentUrl(itemId, file) {
  return '/evolution/asset?item=' + encodeURIComponent(itemId) + '&file=' + encodeURIComponent(file)
}

function publicAttachment(itemId, attachment) {
  return { ...attachment, url: attachmentUrl(itemId, attachment.file) }
}

async function readCards(root) {
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return { items: [], errors: [] }
    throw error
  }
  const items = []
  const errors = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const card = await readCard(root, entry.name)
      if (!card) throw new Error('卡片格式不正确')
      items.push({
        ...card,
        attachments: Array.isArray(card.attachments)
          ? card.attachments.map(attachment => publicAttachment(card.id, attachment))
          : [],
      })
    } catch (error) {
      errors.push({ id: entry.name, error: String(error.message || error) })
    }
  }
  items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  return { items, errors }
}

async function migrateLegacy(p, root) {
  let state
  try {
    state = await readJson(p.legacyState, null)
  } catch (_error) {
    return
  }
  if (!state || !Array.isArray(state.items)) return
  await mkdir(root, { recursive: true })
  for (const item of state.items) {
    if (!item || item.status === 'removed' || typeof item.id !== 'string' || !item.id.trim()) continue
    const target = cardPath(root, item.id)
    if (existsSync(target) || existsSync(legacyCardPath(root, item.id))) continue
    const card = {
      id: item.id,
      title: cleanText(item.title, 160) || '未命名问题',
      body: cleanText(item.body, 6000),
      area: cleanText(item.area, 80),
      attachments: [],
      createdAt: item.createdAt || item.updatedAt || new Date().toISOString(),
      updatedAt: item.updatedAt || item.createdAt || new Date().toISOString(),
      migratedFrom: 'state/items.json',
    }
    await writeCard(root, card)
  }
  await rename(p.legacyState, join(dirname(p.legacyState), 'items.migrated.json')).catch(() => {})
}

function decodeImages(images) {
  if (!Array.isArray(images) || !images.length) return []
  if (images.length > MAX_IMAGES) throw new Error(`一次最多添加 ${MAX_IMAGES} 张截图`)
  return images.map(image => {
    const mime = cleanText(image && image.mime, 40).toLowerCase()
    const extension = IMAGE_TYPES[mime]
    if (!extension) throw new Error('只支持 PNG、JPEG、WebP 或 GIF 图片')
    const raw = String((image && image.data) || '').replace(/^data:[^;]+;base64,/, '')
    let buffer
    try {
      buffer = Buffer.from(raw, 'base64')
    } catch (_error) {
      throw new Error('截图数据不正确')
    }
    if (!buffer.length) throw new Error('截图内容为空')
    if (buffer.length > MAX_IMAGE_BYTES) throw new Error('单张截图不能超过 6 MB')
    return {
      id: randomBytes(5).toString('hex'),
      name: cleanFileName(image.name),
      mime,
      size: buffer.length,
      file: randomBytes(6).toString('hex') + '.' + extension,
      buffer,
    }
  })
}

async function saveIssue(root, p, body) {
  const action = body.action || 'save'
  if (action === 'remove') {
    const id = cleanText(body.id, 80)
    if (!id) throw new Error('问题卡片不存在')
    await rm(join(root, id), { recursive: true, force: true })
    return { ok: true }
  }
  if (action !== 'save' && action !== 'create' && action !== 'edit') throw new Error('无效操作')

  const title = cleanText(body.title, 160).replace(/\s+/g, ' ')
  if (!title) throw new Error('请填写问题标题')
  const requestId = cleanText(body.id, 80)
  const editing = action !== 'create' && Boolean(requestId)
  const existing = editing ? await readCard(root, requestId) : null
  if (editing && !existing) throw new Error('问题卡片不存在')

  const id = existing ? existing.id : randomBytes(8).toString('hex')
  const folder = join(root, id)
  const images = decodeImages(body.images)
  const keep = Array.isArray(body.keepAttachments) ? new Set(body.keepAttachments.map(String)) : null
  const previous = Array.isArray(existing?.attachments) ? existing.attachments : []
  const retained = keep ? previous.filter(attachment => keep.has(attachment.id)) : previous
  const removed = previous.filter(attachment => !retained.includes(attachment))

  await mkdir(join(folder, 'images'), { recursive: true })
  const stored = []
  try {
    for (const image of images) {
      await writeFile(join(folder, 'images', image.file), image.buffer)
      stored.push({
        id: image.id,
        name: image.name,
        mime: image.mime,
        size: image.size,
        file: image.file,
      })
    }
    const now = new Date().toISOString()
    const card = {
      id,
      title,
      body: cleanText(body.body, 6000),
      area: cleanText(body.area, 80),
      attachments: [...retained, ...stored],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    }
    await writeCard(root, card)
    await rm(legacyCardPath(root, id), { force: true })
    for (const attachment of removed) {
      await rm(join(folder, 'images', attachment.file), { force: true }).catch(() => {})
    }
    return { ok: true, item: { ...card, attachments: card.attachments.map(attachment => publicAttachment(id, attachment)) } }
  } catch (error) {
    for (const image of stored) await rm(join(folder, 'images', image.file), { force: true }).catch(() => {})
    if (!editing) await rm(folder, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function status(p, root) {
  const { items, errors } = await readCards(root)
  return {
    ok: true,
    version: VERSION,
    issueRoot: root,
    items,
    errors,
  }
}

async function exportIssues(p, root) {
  const { items } = await readCards(root)
  if (!items.length) return { ok: false, error: '暂无可导出的问题卡片' }
  const text = [
    '# 项目问题清单',
    '',
    ...items.flatMap((item, index) => {
      const images = (item.attachments || []).map(attachment =>
        `![${markdownAlt(attachment.name)}](${item.id}/images/${attachment.file})`)
      return [
        `## ${index + 1}. ${item.title}`,
        '',
        item.area ? `所属项目或板块：${item.area}` : '',
        item.createdAt ? `记录时间：${new Date(item.createdAt).toLocaleString('zh-CN', { hour12: false })}` : '',
        '',
        item.body || '（无补充描述）',
        ...(images.length ? ['', ...images] : []),
        '',
      ]
    }),
  ].join('\n')
  await mkdir(p.root, { recursive: true })
  const path = join(p.root, '项目问题清单.md')
  await writeFile(path, text)
  return { ok: true, path, count: items.length }
}

function configuredPath(value, fallback) {
  const input = String(value || '').trim()
  if (!input) return fallback
  const expanded = input === '~'
    ? homedir()
    : input.startsWith('~/')
      ? join(homedir(), input.slice(2))
      : input
  if (!isAbsolute(expanded)) throw new Error('请填写保存位置的绝对路径')
  return resolve(expanded)
}

async function issueRoot(p) {
  try {
    const config = await readJson(p.settings, {})
    return configuredPath(config.issueRoot, p.issues)
  } catch (_error) {
    return p.issues
  }
}

function nestedPath(from, to) {
  const inside = (parent, child) => {
    const rel = relative(parent, child)
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
  }
  return inside(from, to) || inside(to, from)
}

async function moveIssueRoot(from, to) {
  if (from === to) return 0
  if (nestedPath(from, to)) throw new Error('新保存位置不能位于原目录内部，或包含原目录')
  await mkdir(to, { recursive: true })
  const probe = join(to, '.pdsh-evolution-write-' + randomBytes(4).toString('hex'))
  try {
    await writeFile(probe, '')
    await rm(probe, { force: true })
  } catch (_error) {
    throw new Error('无法写入问题卡片保存位置：' + to)
  }

  let entries = []
  try {
    entries = (await readdir(from, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
  if (!entries.length) return 0

  for (const name of entries) {
    try {
      await readdir(join(to, name))
      throw new Error('目标目录已有同名问题卡片：' + name)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  const moved = []
  try {
    for (const name of entries) {
      await rename(join(from, name), join(to, name))
      moved.push(name)
    }
  } catch (error) {
    for (const name of moved.reverse()) {
      await rename(join(to, name), join(from, name)).catch(() => {})
    }
    if (error.code === 'EXDEV') throw new Error('问题卡片保存位置需与当前目录位于同一磁盘')
    throw error
  }
  return moved.length
}

async function setIssueRoot(p, value) {
  const from = await issueRoot(p)
  const input = String(value || '').trim()
  const to = input ? configuredPath(input, '') : p.issues
  if (from === to) return { root: to, moved: 0 }
  const moved = await moveIssueRoot(from, to)
  try {
    const config = await readJson(p.settings, {})
    const next = { ...config }
    if (to === p.issues) delete next.issueRoot
    else next.issueRoot = to
    await saveJson(p.settings, next)
    return { root: to, moved }
  } catch (error) {
    await moveIssueRoot(to, from).catch(() => {})
    throw error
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
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('请求内容过大')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

function routeError(res, error) {
  send(res, error.statusCode || 500, { ok: false, error: String((error && error.message) || error) })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  const p = layout(cfg.dataRoot)
  let queue = Promise.resolve()
  const mutate = action => {
    const result = queue.then(action)
    queue = result.catch(() => {})
    return result
  }
  const resolveRoot = async () => {
    const root = await issueRoot(p)
    await migrateLegacy(p, root)
    return root
  }

  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path, handler }),
    'evolution.' + path.replace(/\//g, '-').slice(1),
  )

  route('/evolution/status', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    try {
      const root = await resolveRoot()
      send(res, 200, await status(p, root))
    } catch (error) {
      routeError(res, error)
    }
  })

  route('/evolution/item', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    try {
      const root = await resolveRoot()
      const body = JSON.parse(await readBody(req) || '{}')
      send(res, 200, await mutate(() => saveIssue(root, p, body)))
    } catch (error) {
      routeError(res, error)
    }
  })

  route('/evolution/config', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    try {
      const body = JSON.parse(await readBody(req) || '{}')
      send(res, 200, await mutate(async () => {
        const configured = await setIssueRoot(p, body.issueRoot)
        return status(p, configured.root)
      }))
    } catch (error) {
      routeError(res, error)
    }
  })

  route('/evolution/export', async (req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {})
    if (req.method !== 'POST') return send(res, 405, { ok: false })
    try {
      const root = await resolveRoot()
      send(res, 200, await mutate(() => exportIssues(p, root)))
    } catch (error) {
      routeError(res, error)
    }
  })

  route('/evolution/asset', async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, { ok: false })
    try {
      const root = await resolveRoot()
      const url = new URL(req.url, 'http://local')
      const id = url.searchParams.get('item') || ''
      const file = url.searchParams.get('file') || ''
      const card = await readCard(root, id)
      const attachment = card?.attachments?.find(entry => entry.file === file)
      if (!attachment || extname(file) !== '.' + IMAGE_TYPES[attachment.mime]) {
        return send(res, 404, { ok: false, error: '截图不存在' })
      }
      const buffer = await readFile(join(root, id, 'images', file))
      res.writeHead(200, {
        'access-control-allow-origin': '*',
        'content-type': attachment.mime,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      })
      res.end(buffer)
    } catch (error) {
      routeError(res, error)
    }
  })
}
