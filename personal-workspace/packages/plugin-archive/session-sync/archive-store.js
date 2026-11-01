import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { hash } from './sources.js'

const FORMAT = 'personal-session-archive/v1'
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
  await put('.session-archive.json', JSON.stringify({ format: FORMAT }, null, 2) + '\n')
  for (const session of collected.sessions) {
    const dir = join(session.project.key, deviceId, session.source, hash(session.sessionId).slice(0, 24))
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
    await put(join(dir, 'messages.jsonl'), list.map(x => JSON.stringify(x)).join('\n') + '\n')
    await put(join(dir, 'meta.json'), JSON.stringify({
      format: FORMAT, source: session.source, sessionId: session.sessionId, id: session.id,
      title: session.title, cwd: session.cwd, projectPath: session.project.path, deviceId,
    }, null, 2) + '\n')
    counts.sessions += 1
  }
  const statusPath = join('.devices', deviceId + '.json')
  const previous = await json(join(root, statusPath))
  // Hourly checkpoint makes an idle device distinguishable from an offline one, without a commit on every poll.
  if (changed.length || !previous || now - previous.scannedThrough >= 3_600_000 || JSON.stringify(previous.errors) !== JSON.stringify(collected.errors)) {
    await put(statusPath, JSON.stringify({ format: FORMAT, deviceId, scannedThrough: now, windowStart: collected.start, errors: collected.errors, warningCount: collected.warnings.length }, null, 2) + '\n')
  }
  return { changed, ...counts }
}

/** Versioned read-only file export consumed by the report plugin. Skip links and unknown files. */
export async function readArchive(root, start, end) {
  if ((await json(join(root, '.session-archive.json')))?.format !== FORMAT) throw new Error('不是受支持的会话仓库')
  const sessions = [], devices = [], errors = []
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length) {
    const { dir, depth } = queue.pop()
    if ((await lstat(dir)).isSymbolicLink()) continue
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink() || item.name === '.git') continue
      const file = join(dir, item.name)
      if (item.isDirectory()) { if (depth < 5) queue.push({ dir: file, depth: depth + 1 }); continue }
      if (depth === 1 && dir === join(root, '.devices') && item.name.endsWith('.json')) {
        try { devices.push(await json(file)) } catch (error) { errors.push({ path: file, message: error.message }) }
      }
      if (item.name !== 'meta.json' || depth !== 4) continue
      try {
        const meta = await json(file)
        if (meta?.format !== FORMAT) throw new Error('不支持的会话格式')
        const messages = join(dir, 'messages.jsonl')
        if ((await lstat(messages)).isSymbolicLink()) throw new Error('消息文件为符号链接')
        const events = (await readFile(messages, 'utf8')).split('\n').filter(Boolean).map(x => JSON.parse(x))
          .filter(x => Number.isFinite(x.time) && x.time >= start && x.time < end)
        if (events.length) sessions.push({ ...meta, events })
      } catch (error) { errors.push({ path: file, message: error.message }) }
    }
  }
  return { format: FORMAT, sessions, devices, errors }
}
