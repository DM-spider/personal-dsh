#!/usr/bin/env node
/**
 * 插件包验证工具（无依赖，可用独立 node 跑）
 *
 * 只做"能不能装、装得像不像"的确定性检查，不启动宿主、不碰用户数据：
 *   1. 每个包的 package.json 必填字段与 dsh 声明
 *   2. cordis.patch.yml 存在且包含 insert 行，行 id 全局唯一
 *   3. 所有源码 .js（含内部模块）通过 `node --check`
 *   4. locale/*.json 可解析，meta.title 与 meta.description 存在
 *   5. icon.svg 存在且小于 256 KiB
 *
 * 用法：node verify.mjs --workspace <personal-workspace> [--json]
 * 退出码：0 全通过，1 有失败项。
 */
import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function argOf(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const workspace = resolve(argOf('--workspace', process.cwd()))
const asJson = args.includes('--json')

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail || '' })
}

function checkJs(file) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (result.status === 0) return { ok: true, detail: '' }
  return { ok: false, detail: (result.stderr || String(result.error || '')).split('\n').slice(0, 3).join(' ').slice(0, 300) }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (_error) {
    return null
  }
}

async function sourceFiles(dir, prefix = '') {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const name = prefix + entry.name
    if (entry.isDirectory()) files.push(...await sourceFiles(join(dir, entry.name), name + '/'))
    else if (entry.name.endsWith('.js')) files.push(name)
  }
  return files.sort()
}

async function main() {
  const packagesDir = join(workspace, 'packages')
  let entries = []
  try {
    entries = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch (_error) {
    record('packages 目录', false, packagesDir)
    return finish()
  }
  if (entries.length === 0) record('packages 目录', false, '没有任何包')

  const patchIds = new Map()
  for (const name of entries.sort()) {
    const dir = join(packagesDir, name)
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) {
      record(name + ' · package.json', false, '缺失')
      continue
    }
    const pkg = await readJson(pkgPath)
    if (!pkg) {
      record(name + ' · package.json', false, 'JSON 解析失败')
      continue
    }
    record(name + ' · 名称版本', Boolean(pkg.name && pkg.version), String(pkg.name || '') + '@' + String(pkg.version || ''))

    record(name + ' · dsh.bundle.patch', Boolean(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch), '')
    const patchPath = join(dir, 'cordis.patch.yml')
    const patch = existsSync(patchPath) ? await readFile(patchPath, 'utf8') : ''
    const okPatch = patch.includes('- insert:') && /id:\s*\S+/.test(patch) && /name:\s*['"]?\S+/.test(patch)
    record(name + ' · cordis.patch.yml', okPatch, existsSync(patchPath) ? '' : '缺失')
    const ids = [...patch.matchAll(/^\s*-\s*id:\s*(\S+)\s*$/gm)].map((match) => match[1])
    for (const id of ids) {
      if (patchIds.has(id)) record(name + ' · 行 id 唯一', false, 'id ' + id + ' 与 ' + patchIds.get(id) + ' 冲突')
      else patchIds.set(id, name)
    }
    for (const file of new Set(['index.js', 'client.js', ...await sourceFiles(dir)])) {
      const path = join(dir, file)
      if (!existsSync(path)) {
        record(name + ' · ' + file, false, '缺失')
        continue
      }
      const result = checkJs(path)
      record(name + ' · ' + file + ' 语法', result.ok, result.detail)
    }
    const localeDir = join(dir, 'locale')
    if (existsSync(localeDir)) {
      for (const locale of await readdir(localeDir)) {
        if (!locale.endsWith('.json')) continue
        const data = await readJson(join(localeDir, locale))
        const okMeta = Boolean(data && data.meta && data.meta.title && data.meta.description)
        record(name + ' · locale/' + locale, okMeta, okMeta ? '' : '缺少 meta.title 或 meta.description')
      }
    } else {
      record(name + ' · locale', false, '缺少 locale 目录')
    }
    const icon = join(dir, 'icon.svg')
    if (!existsSync(icon)) {
      record(name + ' · icon', false, '缺失')
    } else {
      const info = await stat(icon)
      record(name + ' · icon', info.size <= 256 * 1024 && info.size > 0, info.size + ' B')
    }
    // Windows PowerShell 5.1 用 ANSI 读无 BOM 的脚本；中文注释会让解析直接失败。
    const toolsDir = join(dir, 'tools')
    if (existsSync(toolsDir)) {
      for (const file of await readdir(toolsDir)) {
        if (!file.endsWith('.ps1')) continue
        const buffer = await readFile(join(toolsDir, file))
        const hasBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
        record(name + ' · ' + file + ' BOM', hasBom, hasBom ? '' : '缺少 UTF-8 BOM，PowerShell 5.1 会解析失败')
      }
    }
  }
  finish()
}

function finish() {
  const failed = checks.filter((check) => !check.ok)
  const summary = {
    ok: failed.length === 0,
    workspace,
    checkedAt: new Date().toISOString(),
    total: checks.length,
    failed: failed.length,
    checks,
  }
  if (asJson) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  } else {
    for (const check of checks) {
      console.log((check.ok ? 'ok   ' : 'FAIL ') + check.name + (check.detail ? '  (' + check.detail + ')' : ''))
    }
    console.log('---')
    console.log(failed.length === 0 ? '全部通过（' + checks.length + ' 项）' : failed.length + ' 项失败 / 共 ' + checks.length + ' 项')
  }
  process.exit(summary.ok ? 0 : 1)
}

await main()
