#!/usr/bin/env node
/**
 * 手动恢复工具（不依赖任何插件，坏成什么样都能跑）
 *
 * 用法（用宿主自带 node）：
 *   node recover.mjs list    --profile <profileDir>
 *   node recover.mjs backup  --profile <profileDir> --data <dataRoot>
 *   node recover.mjs restore --profile <profileDir> --data <dataRoot> --from <backupId>
 *   node recover.mjs prune   --data <dataRoot> --keep 5
 *
 * 它只动 profile 的四个配置文件（package.json / cordis.patch.yml / cordis.yml / pnpm-lock.yaml），
 * 不碰插件代码、不碰用户数据；恢复后需要重启 dsh 才生效。
 */
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const FILES = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-lock.yaml']

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        out[key] = next
        i += 1
      } else {
        out[key] = true
      }
    } else {
      out._.push(token)
    }
  }
  return out
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (_error) {
    return null
  }
}

async function commandList(profile) {
  const pkg = await readJson(join(profile, 'package.json'))
  if (!pkg) {
    console.error('读不到 profile 的 package.json：' + profile)
    process.exit(1)
  }
  const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []
  console.log('profile: ' + profile)
  console.log('bundles:')
  for (const name of bundles) {
    const meta = await readJson(join(profile, 'node_modules', name, 'package.json'))
    console.log('  - ' + name + (meta ? ' @' + meta.version : ' (未安装)'))
  }
  const deps = Object.entries(pkg.dependencies || {})
  if (deps.length > 0) {
    console.log('dependencies:')
    for (const [name, spec] of deps) {
      const meta = await readJson(join(profile, 'node_modules', name, 'package.json'))
      console.log('  - ' + name + '  ' + spec + (meta ? '  (实际 ' + meta.version + ')' : '  (未安装)'))
    }
  }
  const patch = await readFile(join(profile, 'cordis.patch.yml'), 'utf8').catch(() => '')
  const rows = patch.split(/\r?\n/).filter((line) => /^\s*-\s+id:/.test(line))
  console.log('patch rows: ' + rows.length)
}

async function commandBackup(profile, data) {
  const id = stamp()
  const dir = join(data, 'evolution', 'backups', id, 'profile')
  await mkdir(dir, { recursive: true })
  const copied = []
  for (const name of FILES) {
    const source = join(profile, name)
    try {
      await stat(source)
    } catch (_error) {
      continue
    }
    await cp(source, join(dir, name))
    copied.push(name)
  }
  await writeFile(
    join(dir, '..', 'meta.json'),
    JSON.stringify({ id, createdAt: new Date().toISOString(), profile, files: copied }, null, 2),
    'utf8',
  )
  console.log('backup ' + id + ' -> ' + dir)
  console.log('files: ' + copied.join(', '))
  console.log('恢复命令：node recover.mjs restore --profile "' + profile + '" --data "' + data + '" --from ' + id)
}

async function commandRestore(profile, data, from) {
  if (!from) {
    console.error('缺少 --from <backupId>，先运行 list-backups 看有哪些')
    process.exit(1)
  }
  const dir = join(data, 'evolution', 'backups', from, 'profile')
  let names
  try {
    names = await readdir(dir)
  } catch (_error) {
    console.error('找不到备份：' + dir)
    process.exit(1)
  }
  // 恢复前先给当前状态再备份一次，避免"恢复"本身把现场弄丢。
  await commandBackup(profile, data)
  for (const name of names) {
    await cp(join(dir, name), join(profile, name), { force: true })
    console.log('restored ' + name)
  }
  console.log('已恢复备份 ' + from + '，重启 dsh 后生效。')
}

async function commandPrune(data, keep) {
  const root = join(data, 'evolution', 'backups')
  let names = []
  try {
    names = (await readdir(root)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
  } catch (_error) {
    console.log('没有备份目录：' + root)
    return
  }
  const drop = names.slice(0, Math.max(0, names.length - keep))
  for (const name of drop) {
    await rm(join(root, name), { recursive: true, force: true })
    console.log('pruned ' + name)
  }
  console.log('保留 ' + Math.min(names.length, keep) + ' 份备份')
}

const args = parseArgs(process.argv.slice(2))
const action = args._[0]
const profile = args.profile ? resolve(args.profile) : null
const data = args.data ? resolve(args.data) : null

if (!action || !['list', 'backup', 'restore', 'prune'].includes(action)) {
  console.error('用法：recover.mjs <list|backup|restore|prune> --profile <dir> [--data <dir>] [--from <id>] [--keep N]')
  process.exit(1)
}
if ((action === 'list' || action === 'backup' || action === 'restore') && !profile) {
  console.error('缺少 --profile')
  process.exit(1)
}
if ((action === 'backup' || action === 'restore' || action === 'prune') && !data) {
  console.error('缺少 --data')
  process.exit(1)
}

if (action === 'list') await commandList(profile)
if (action === 'backup') await commandBackup(profile, data)
if (action === 'restore') await commandRestore(profile, data, args.from)
if (action === 'prune') await commandPrune(data, Number(args.keep || 5))
