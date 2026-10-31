#!/usr/bin/env node
/**
 * 发布记录生成器：把"这次发布到底是什么"固化成一份可回滚的清单。
 *
 * 记录内容（对应 V1 方案 §12.8）：
 *   - 宿主版本、平台、node/pnpm 版本（来自 dsh 运行时的 runtime.json）
 *   - profile 里声明的 bundles 与依赖、实际安装版本、patch 行
 *   - 每个插件的包路径与版本
 *   - 数据版本（<数据根>/.data-version，缺省写 1）
 *   - 最近一次 profile 备份的 id 与回滚命令
 *
 * 用法：node manifest.mjs --profile <profileDir> --data <dataRoot> [--out <file>]
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function argOf(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const profile = resolve(argOf('--profile', process.env.DSH_PROFILE_DIR || ''))
const data = resolve(argOf('--data', ''))
const out = resolve(argOf('--out', join(data, 'release', 'manifest.json')))
const runtimePath = argOf('--runtime', join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json'))

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (_error) {
    return null
  }
}

async function dataVersion() {
  const file = join(data, '.data-version')
  if (!existsSync(file)) {
    await writeFile(file, '1\n', 'utf8')
    return 1
  }
  const raw = (await readFile(file, 'utf8')).trim()
  const value = Number(raw)
  return Number.isFinite(value) ? value : 1
}

async function latestBackup() {
  const root = join(data, 'evolution', 'backups')
  try {
    const names = (await readdir(root)).filter((name) => /^\d{8}-\d{6}$/.test(name)).sort()
    return names.length > 0 ? names[names.length - 1] : null
  } catch (_error) {
    return null
  }
}

const pkg = await readJson(join(profile, 'package.json'))
if (!pkg) {
  console.error('读不到 profile 的 package.json：' + profile)
  process.exit(1)
}

const runtime = await readJson(runtimePath)
const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []
const dependencies = pkg.dependencies || {}

const installed = []
for (const [name, spec] of Object.entries(dependencies)) {
  const meta = await readJson(join(profile, 'node_modules', name, 'package.json'))
  installed.push({
    name,
    spec,
    version: meta ? meta.version : null,
    resolved: meta ? (meta.dsh && meta.dsh.bundle ? 'bundle' : 'package') : 'missing',
  })
}

for (const name of bundles) {
  if (installed.some((item) => item.name === name)) continue
  const meta = await readJson(join(profile, 'node_modules', name, 'package.json'))
  installed.push({ name, spec: '(bundle)', version: meta ? meta.version : null, resolved: meta ? 'bundle' : 'builtin' })
}

const patch = await readFile(join(profile, 'cordis.patch.yml'), 'utf8').catch(() => '')
const rows = [...patch.matchAll(/^\s*-\s*id:\s*(\S+)\s*$/gm)].map((match) => match[1])

const backup = await latestBackup()
const manifest = {
  generatedAt: new Date().toISOString(),
  host: {
    desktopVersion: runtime ? runtime.desktopVersion : 'unknown',
    platform: runtime ? runtime.platform : process.platform,
    arch: runtime ? runtime.arch : process.arch,
    node: runtime ? runtime.node : process.version,
    pnpm: runtime ? runtime.pnpm : null,
    payloadDigest: runtime ? runtime.payloadDigest : null,
  },
  profile: {
    path: profile,
    bundles,
    patchRows: rows,
  },
  plugins: installed,
  data: {
    root: data,
    version: await dataVersion(),
  },
  rollback: {
    latestBackup: backup,
    steps: [
      'node tools/recovery/recover.mjs backup --profile "' + profile + '" --data "' + data + '"',
      'node tools/recovery/recover.mjs restore --profile "' + profile + '" --data "' + data + '" --from <backupId>',
      '重启 dsh 后生效；回滚不删除升级期间产生的用户文档与日报',
    ],
  },
  verify: 'node tools/verify/verify.mjs --workspace <personal-workspace>',
}

await mkdir(resolve(out, '..'), { recursive: true })
await writeFile(out, JSON.stringify(manifest, null, 2), 'utf8')
console.log('manifest -> ' + out)
console.log('host: ' + manifest.host.desktopVersion + ' · node ' + manifest.host.node)
console.log('plugins: ' + manifest.plugins.map((item) => item.name + '@' + (item.version || '?')).join(', '))
console.log('data version: ' + manifest.data.version + ' · latest backup: ' + (backup || 'none'))
