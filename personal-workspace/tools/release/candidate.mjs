#!/usr/bin/env node
/**
 * 隔离候选：改代码前后都在副本里操作，避免宿主 HMR 在编辑中途重载半成品。
 *
 * 用法：
 *   node candidate.mjs create  --workspace <ws> --data <root> --package <名称> --id <条目ID>
 *   node candidate.mjs list    --data <root>
 *   node candidate.mjs apply   --workspace <ws> --data <root> --candidate <候选名>
 *   node candidate.mjs discard --data <root> --candidate <候选名>
 *
 * 约定：
 *   - 候选目录在 <数据根>/evolution/candidates/<候选名>/<包名>/
 *   - create 只复制，不改动工作区；
 *   - apply 先给当前包做一次快照再覆盖，覆盖前不校验内容（校验交给 verify.mjs）；
 *   - discard 只删候选，不动工作区。
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function argOf(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const action = args[0]
const workspace = argOf('--workspace', '')
const data = argOf('--data', '')
const pkgName = argOf('--package', '')
const itemId = argOf('--id', 'untracked')
const candidate = argOf('--candidate', '')

if (!action || !['create', 'list', 'apply', 'discard'].includes(action)) {
  console.error('用法：candidate.mjs <create|list|apply|discard> ...')
  process.exit(1)
}
if (!data) {
  console.error('缺少 --data')
  process.exit(1)
}

const root = resolve(data, 'evolution', 'candidates')

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
}

async function create() {
  if (!workspace || !pkgName) {
    console.error('create 需要 --workspace 与 --package')
    process.exit(1)
  }
  const source = join(resolve(workspace), 'packages', pkgName)
  if (!existsSync(source)) {
    console.error('找不到包：' + source)
    process.exit(1)
  }
  const name = itemId + '-' + stamp()
  const dir = join(root, name, pkgName)
  await mkdir(dir, { recursive: true })
  await cp(source, dir, { recursive: true })
  await writeFile(
    join(root, name, 'meta.json'),
    JSON.stringify({ name, package: pkgName, itemId, createdAt: new Date().toISOString(), source }, null, 2),
    'utf8',
  )
  console.log('candidate ' + name)
  console.log('path: ' + dir)
  console.log('改完运行：node candidate.mjs apply --workspace "' + workspace + '" --data "' + data + '" --candidate ' + name)
}

async function list() {
  if (!existsSync(root)) {
    console.log('还没有候选目录：' + root)
    return
  }
  for (const name of (await readdir(root)).sort()) {
    const metaPath = join(root, name, 'meta.json')
    if (!existsSync(metaPath)) continue
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'))
      console.log(name + '  pkg=' + meta.package + '  item=' + meta.itemId + '  at=' + meta.createdAt)
    } catch (_error) {
      console.log(name + '  (meta 损坏)')
    }
  }
}

async function apply() {
  if (!workspace || !candidate) {
    console.error('apply 需要 --workspace 与 --candidate')
    process.exit(1)
  }
  const metaPath = join(root, candidate, 'meta.json')
  if (!existsSync(metaPath)) {
    console.error('找不到候选：' + candidate)
    process.exit(1)
  }
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  const target = join(resolve(workspace), 'packages', meta.package)
  const snapshot = join(root, candidate, 'pre-apply-snapshot')
  await cp(target, snapshot, { recursive: true })
  await cp(join(root, candidate, meta.package), target, { recursive: true, force: true })
  console.log('applied ' + candidate + ' -> ' + target)
  console.log('应用前快照：' + snapshot)
  console.log('下一步：node tools/verify/verify.mjs --workspace "' + resolve(workspace) + '"')
}

async function discard() {
  if (!candidate) {
    console.error('discard 需要 --candidate')
    process.exit(1)
  }
  const dir = join(root, candidate)
  if (!existsSync(dir)) {
    console.error('找不到候选：' + candidate)
    process.exit(1)
  }
  await rm(dir, { recursive: true, force: true })
  console.log('discarded ' + candidate)
}

if (action === 'create') await create()
if (action === 'list') await list()
if (action === 'apply') await apply()
if (action === 'discard') await discard()
