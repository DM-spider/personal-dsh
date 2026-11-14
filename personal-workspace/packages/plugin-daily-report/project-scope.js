import { posix, win32 } from 'node:path'
import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'

function portablePath(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const text = value.trim()
  const flavor = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(text) ? win32 : posix
  if (!flavor.isAbsolute(text)) return ''
  const path = flavor.normalize(text).replace(/\\/g, '/')
  return /^[a-z]:\/$/i.test(path) ? path : path.replace(/\/+$/, '') || '/'
}

const normalizedPath = value => portablePath(value).toLowerCase()
const nameKey = value => String(value || '').trim().toLowerCase()
const inside = (value, base) => value === base || value.startsWith(base.endsWith('/') ? base : base + '/')

export function containsPath(parent, child) {
  const base = normalizedPath(parent), value = normalizedPath(child)
  return Boolean(base && value && inside(value, base))
}

export function normalizeProjectRoots(raw) {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('项目根目录配置不合法')
  const result = {}
  for (const [scope, roots] of Object.entries(raw)) {
    if (!['work', 'study'].includes(scope) || !roots || typeof roots !== 'object') throw new Error('项目根目录配置不合法')
    const paths = Array.isArray(roots) ? roots : [roots.localPath, roots.archivePath].filter(Boolean)
    if (paths.length > 100) throw new Error('最多可填写 100 个项目路径')
    const unique = new Map()
    for (const value of paths) {
      const path = portablePath(value)
      if (!path) throw new Error('项目路径必须是绝对路径')
      const key = normalizedPath(path)
      if (!unique.has(key)) unique.set(key, path)
    }
    result[scope] = [...unique.values()]
  }
  return result
}

const projectMarkers = new Set(['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'Package.swift', 'Makefile'])
const supportDirectories = new Set(['node_modules', 'src', 'lib', 'test', 'tests', 'docs', 'dist', 'build', 'target', 'vendor', 'assets', 'public', 'scripts', 'config', 'coverage', 'venv', '__pycache__'])
export const projectNameKey = name => name.normalize('NFC').toLowerCase()

export async function localProjectResolver(root, archivedNames = []) {
  if (!(await lstat(root)).isDirectory()) throw new Error('请选择实际的本机项目目录')
  const rootEntries = await readdir(root, { withFileTypes: true })
  const rootIsProject = rootEntries.some(entry => projectMarkers.has(entry.name))
  const knownNames = new Set(archivedNames.map(projectNameKey))
  const children = new Map()
  const archives = new Set()
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || supportDirectories.has(entry.name.toLowerCase())) continue
    const entries = await readdir(posix.join(root, entry.name), { withFileTypes: true }).catch(() => [])
    if (entries.some(child => child.name === '.session-archive.json')) {
      archives.add(projectNameKey(entry.name))
      continue
    }
    const known = knownNames.has(projectNameKey(entry.name)) || entries.some(child => projectMarkers.has(child.name))
    if (!rootIsProject || known) children.set(projectNameKey(entry.name), entry.name)
  }
  const rootName = root.split('/').filter(Boolean).at(-1) || root
  return cwd => {
    if (!containsPath(root, cwd)) return null
    const child = projectNameKey(portablePath(cwd).slice(root.length).split('/').filter(Boolean)[0] || '')
    return archives.has(child) ? null : children.get(child) || rootName
  }
}

export function matchProject(input, projects, scope) {
  const session = typeof input === 'string' ? { cwd: input } : input || {}
  const candidates = [
    [session.archivePaths || [], project => project.archivePath ? [project.archivePath] : []],
    [[session.cwd], project => project.localPath && !session.archived ? [project.localPath] : project.paths || [project.path]],
    [[session.projectPath], project => project.paths || [project.path]],
    [session.archivePaths || [], project => project.paths || [project.path]],
  ]
  for (const [paths, configured] of candidates) {
    let selected = null, length = -1
    for (const project of projects || []) for (const path of configured(project)) {
      const base = normalizedPath(path)
      if (base && base.length > length && paths.some(value => {
        const candidate = normalizedPath(value)
        return candidate && inside(candidate, base)
      })) {
        selected = project
        length = base.length
      }
    }
    if (selected) return { matched: scope === undefined || selected.scope === scope, project: selected }
  }
  return { matched: false, project: null }
}

export function normalizeProjects(list, legacy = false) {
  if (!Array.isArray(list) || list.length > 100) throw new Error('项目必须为列表，最多 100 项')
  const names = new Set(), owners = new Set()
  return list.map(item => {
    if (!item || typeof item !== 'object') throw new Error('项目配置不合法')
    const explicit = Object.hasOwn(item, 'localPath') || Object.hasOwn(item, 'archivePath')
    const readPath = (value, label) => {
      if (value === undefined || value === '') return ''
      const path = portablePath(value)
      if (!path) throw new Error(label + '必须是绝对路径')
      return path
    }
    const localPath = explicit ? readPath(item.localPath, '本机项目目录') : ''
    const archivePath = explicit ? readPath(item.archivePath, '下载的会话目录') : ''
    const source = explicit ? [localPath, archivePath].filter(Boolean) : item.paths === undefined && item.path ? [item.path] : item.paths || []
    if (!Array.isArray(source) || source.length > 100) throw new Error('项目路径必须为列表，最多 100 项')
    const uniquePaths = new Map()
    for (const value of source) {
      const path = portablePath(value)
      if (!path) throw new Error('项目路径必须是绝对地址，支持本机或远端的 Windows/macOS 路径')
      const key = normalizedPath(path)
      if (!uniquePaths.has(key)) uniquePaths.set(key, path)
    }
    const paths = [...uniquePaths.values()]
    if (!paths.length) throw new Error('请至少填写一个项目路径')
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const display = name || (legacy ? paths[0]?.split('/').filter(Boolean).at(-1) : '')
    if (!display) throw new Error('请填写项目名称')
    const scope = item.scope || 'work'
    if (!['work', 'study'].includes(scope)) throw new Error('项目类型请选择工作或学习')
    const key = scope + ':' + nameKey(display)
    if (names.has(key)) throw new Error('项目名称重复，请把路径添加到同一个项目：' + display)
    names.add(key)
    if (localPath && archivePath && normalizedPath(localPath) === normalizedPath(archivePath)) throw new Error('本机项目目录和下载的会话目录应分别填写')
    for (const path of paths) {
      const value = normalizedPath(path)
      if (owners.has(value)) throw new Error('同一路径不能放入多个项目：' + path)
      owners.add(value)
    }
    return { id: 'project-' + createHash('sha1').update(key).digest('hex').slice(0, 12), name: display, scope, ...(explicit ? { localPath, archivePath } : { paths }) }
  })
}

export function migrateProjects(raw) {
  const source = Array.isArray(raw.categories) ? raw.categories : raw.projects || []
  const projects = new Map(), owners = new Set()
  for (const rawItem of Array.isArray(source) ? source : []) {
    const value = typeof rawItem === 'string' ? { path: rawItem } : rawItem
    if (!value || typeof value !== 'object') continue
    const sourcePaths = value.paths === undefined ? [value.path] : value.paths
    if (!Array.isArray(sourcePaths)) continue
    const paths = sourcePaths.map(portablePath).filter(Boolean)
    let item
    try { [item] = normalizeProjects([{ ...value, paths }], true) } catch { continue }
    const key = item.scope + ':' + nameKey(item.name)
    const available = item.paths.filter(path => !owners.has(normalizedPath(path)))
    if (!available.length) continue
    for (const path of available) owners.add(normalizedPath(path))
    const existing = projects.get(key)
    if (existing) existing.paths.push(...available)
    else projects.set(key, { ...item, paths: available })
  }
  return normalizeProjects([...projects.values()])
}
