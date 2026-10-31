import { resolve } from 'node:path'

function normalizedPath(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  return resolve(value).toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '')
}

/** The most specific configured directory owns a session, including nested projects. */
export function matchProject(cwd, projects, scope) {
  const value = normalizedPath(cwd)
  if (!value) return { matched: false, project: null }
  let selected = null
  let length = -1
  for (const project of projects || []) {
    const base = normalizedPath(project.path)
    if (base && base.length > length && (value === base || value.startsWith(base + '\\'))) {
      selected = project
      length = base.length
    }
  }
  if (!selected || selected.scope !== scope) return { matched: false, project: null }
  return { matched: true, project: selected }
}
