import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { hash, pathKey, projectOf, safeName } from './sources.js'

const FORMAT = 'personal-session-archive/v1'
export function archiveSessionDirectory(session) {
  const category = safeName(session.category || session.project.key)
  const project = session.project.name || projectOf(session.cwd, session.project.path)?.key || category
  const name = project.toLowerCase(), safe = safeName(name).replace(/^\./, '_')
  const folder = safe === name ? safe : safe.slice(0, 39) + '-' + hash(name).slice(0, 8)
  const record = session.source + '-' + hash(session.sessionId).slice(0, 24)
  if (!session.category && session.project.name) return join(folder, record)
  return folder === category.toLowerCase() ? join(category, record) : join(category, folder, record)
}

function isSessionRecord(meta, depth, directory) {
  if (meta?.format !== FORMAT || !['codex', 'claude', 'workbuddy', 'dsh'].includes(meta.source)) return false
  return depth === 4 || ([2, 3].includes(depth) && directory === meta.source + '-' + hash(meta.sessionId).slice(0, 24))
}
export async function json(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}
export async function atomic(file, text) {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + `.tmp-${process.pid}`
  await writeFile(temp, text, 'utf8')
  await rename(temp, file)
}
async function safeTarget(root, relative) {
  const target = resolve(root, relative)
  if (!target.startsWith(resolve(root) + sep)) throw new Error('输出路径越界')
  let cursor = resolve(root)
  const rootInfo = await lstat(cursor)
  if (rootInfo.isSymbolicLink()) throw new Error('输出目录不能是目录联接')
  for (const part of relative.split(/[\\/]/)) {
    if (!part || part === '.' || part === '..') throw new Error('非法输出路径')
    cursor = join(cursor, part)
    const info = await lstat(cursor).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (info?.isSymbolicLink()) throw new Error('输出路径包含符号链接或目录联接')
  }
  return target
}

async function existingSessionDirectories(root, names, deviceId) {
  const found = new Map()
  if (!names.size) return found
  async function scan(relative, depth) {
    const entries = await readdir(join(root, relative), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git' || (depth === 0 && entry.name === '.devices')) continue
      const directory = join(relative, entry.name)
      if (depth > 0 && /^(codex|claude|workbuddy|dsh)-[a-f0-9]{24}$/.test(entry.name)) {
        if (!names.has(entry.name)) continue
        const meta = await json(await safeTarget(root, join(directory, 'meta.json')))
        if (meta?.deviceId === deviceId && isSessionRecord(meta, depth + 1, entry.name)) {
          found.set(sessionKey(entry.name, meta.cwd), directory)
          continue
        }
      }
      if (depth < 2) await scan(directory, depth + 1)
    }
  }
  await scan('', 0)
  return found
}

const sessionKey = (record, cwd) => record + ':' + pathKey(cwd)

export async function saveArchive(root, deviceId, collected, now = Date.now()) {
  const changed = [], counts = { sessions: 0, messages: 0, updated: 0 }
  const put = async (relative, text) => {
    const file = await safeTarget(root, relative)
    const old = await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (old === text) return
    await atomic(file, text); changed.push(relative.replace(/\\/g, '/'))
  }
  const marker = await json(join(root, '.session-archive.json'))
  if (marker && marker.format !== FORMAT) throw new Error('会话仓库格式不兼容')
  const statusPath = join('.devices', deviceId + '.json')
  const previous = await json(await safeTarget(root, statusPath))
  const legacy = marker && !previous?.projectLayout
    ? await readArchive(root, 0, Infinity, { legacyDevice: deviceId })
    : { sessions: [], errors: [] }
  if (legacy.errors.length) throw new Error('旧会话读取失败：' + legacy.errors[0].message)
  await put('.session-archive.json', JSON.stringify({ format: FORMAT }, null, 2) + '\n')
  const historical = legacy.sessions.map(({ project, projectPath, category, archiveCategory, ...session }) => ({
    ...session, category: category || archiveCategory, project: { name: project, path: projectPath, key: archiveCategory },
  }))
  const automatic = collected.sessions.filter(session => !session.category)
  const existing = marker ? await existingSessionDirectories(root, new Set(automatic.map(session => basename(archiveSessionDirectory(session)))), deviceId) : new Map()
  for (const session of historical) {
    const dir = archiveSessionDirectory(session), key = sessionKey(basename(dir), session.cwd)
    if (!existing.has(key)) existing.set(key, dir)
  }
  const byDirectory = new Map()
  for (const session of [...historical, ...collected.sessions]) {
    const proposed = archiveSessionDirectory(session)
    const dir = (!session.category && existing.get(sessionKey(basename(proposed), session.cwd))) || proposed
    const earlier = byDirectory.get(dir)
    byDirectory.set(dir, earlier ? { ...session, events: [...earlier.events, ...session.events] } : session)
  }
  for (const [dir, session] of byDirectory) {
    const metaPath = join(dir, 'meta.json')
    const previousMeta = await json(await safeTarget(root, metaPath))
    const file = await safeTarget(root, join(dir, 'messages.jsonl'))
    const old = await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
    const events = new Map()
    for (const line of old.split('\n')) if (line.trim()) { const item = JSON.parse(line); events.set(item.id, item) }
    for (const event of session.events) {
      const previous = events.get(event.id)
      if (!previous) counts.messages += 1
      else if (JSON.stringify(previous) !== JSON.stringify(event)) counts.updated += 1
      events.set(event.id, event)
    }
    const list = [...events.values()].sort((a, b) => a.time - b.time)
    const messages = list.map(x => JSON.stringify(x)).join('\n') + '\n'
    if (previousMeta && previousMeta.deviceId !== deviceId) {
      if (old !== messages) throw new Error('另一台上传端已写入同一会话，内容不同：' + session.sessionId)
      counts.sessions += 1
      continue
    }
    await put(metaPath, JSON.stringify({
      format: FORMAT, source: session.source, sessionId: session.sessionId, id: previousMeta?.id,
      title: session.title, category: previousMeta?.category || session.category, project: session.project.name,
      cwd: session.cwd, projectPath: session.project.path, deviceId,
    }, null, 2) + '\n')
    await put(join(dir, 'messages.jsonl'), messages)
    counts.sessions += 1
  }
  // Hourly checkpoint makes an idle device distinguishable from an offline one, without a commit on every poll.
  if (changed.length || !previous?.projectLayout || now - previous.scannedThrough >= 3_600_000 || JSON.stringify(previous.errors) !== JSON.stringify(collected.errors)) {
    await put(statusPath, JSON.stringify({ format: FORMAT, deviceId, projectLayout: true, scannedThrough: now, windowStart: collected.start, errors: collected.errors, warningCount: collected.warnings.length }, null, 2) + '\n')
  }
  return { changed, ...counts }
}

export async function readDeviceStatus(root) {
  const devices = [], errors = []
  const dir = join(root, '.devices')
  try {
    if (!(await lstat(dir)).isDirectory()) return { devices, errors }
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isFile() || !item.name.endsWith('.json')) continue
      const file = join(dir, item.name)
      try {
        const data = await json(file)
        if (data) devices.push(data)
      } catch (error) { errors.push({ path: file, message: error.message }) }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') errors.push({ path: dir, message: error.message })
  }
  return { devices, errors }
}

/** Versioned read-only file export consumed by the report plugin. Skip links and unknown files. */
export async function readArchive(root, start, end, { legacyDevice } = {}) {
  if ((await json(join(root, '.session-archive.json')))?.format !== FORMAT) throw new Error('不是受支持的会话仓库')
  const { devices, errors } = legacyDevice ? { devices: [], errors: [] } : await readDeviceStatus(root)
  const sessions = new Map()
  const queue = [{ dir: root, parts: [] }]
  while (queue.length) {
    const { dir, parts } = queue.pop()
    const depth = parts.length
    if ((await lstat(dir)).isSymbolicLink()) continue
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink() || item.name === '.git' || (depth === 0 && item.name === '.devices')) continue
      const file = join(dir, item.name)
      if (item.isDirectory()) {
        if (depth < 4 && (!legacyDevice || (depth !== 1 || item.name === legacyDevice))) queue.push({ dir: file, parts: [...parts, item.name] })
        continue
      }
      if (item.name !== 'meta.json' || ![2, 3, 4].includes(depth)) continue
      if (legacyDevice && depth !== 4) continue
      try {
        const meta = await json(file)
        if (!isSessionRecord(meta, depth, dir.split(sep).at(-1))) throw new Error('不支持的会话格式')
        const messages = join(dir, 'messages.jsonl')
        if ((await lstat(messages)).isSymbolicLink()) throw new Error('消息文件为符号链接')
        const events = (await readFile(messages, 'utf8')).split('\n').filter(Boolean).map(x => JSON.parse(x))
          .filter(x => Number.isFinite(x.time) && x.time >= start && x.time < end)
        if (events.length) {
          if (legacyDevice && meta.deviceId && meta.deviceId !== legacyDevice) throw new Error('旧档案的设备标识与目录不一致')
          const directory = depth === 4
            ? archiveSessionDirectory({ ...meta, category: meta.category || parts[0], project: { name: meta.project, path: meta.projectPath, key: parts[0] } })
            : join(...parts)
          const key = JSON.stringify([meta.source, meta.sessionId, meta.cwd, directory])
          const current = sessions.get(key) || { ...meta, id: meta.id ?? `${meta.source}:${meta.sessionId}`, archiveCategory: parts[0], events: new Map() }
          for (const event of events) if (depth !== 4 || !current.events.has(event.id)) current.events.set(event.id, event)
          sessions.set(key, current)
        }
      } catch (error) { errors.push({ path: file, message: error.message }) }
    }
  }
  return { format: FORMAT, sessions: [...sessions.values()].map(session => ({ ...session, events: [...session.events.values()].sort((left, right) => left.time - right.time) })), devices, errors }
}
