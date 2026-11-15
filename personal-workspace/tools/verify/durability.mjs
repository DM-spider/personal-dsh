#!/usr/bin/env node
/**
 * 数据完整性自检：重启/换机前先确认"该在的东西都在，而且能解析"。
 *
 * 它不判断业务正确性，只判断可恢复性：
 *   - 索引、问题卡片元数据、复盘元数据和发布记录是否可解析
 *   - 归档索引里的副本是否真的在磁盘上
 *   - 备份与候选目录结构是否正常
 *   - 数据版本文件是否存在
 *
 * 用法：node durability.mjs --data <数据根> [--json]
 * 退出码：0 全通过；1 有失败项。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const CARD_META_START = '<!-- pdsh-evolution-card\n'
const CARD_META_END = '\n-->'

const args = process.argv.slice(2)
function argOf(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const data = resolve(argOf('--data', ''))
const asJson = args.includes('--json')

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: String(detail || '') })
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (_error) {
    return null
  }
}

async function validIssueCard(folder, id) {
  const markdown = join(folder, 'card.md')
  if (!existsSync(markdown)) {
    const legacy = await readJson(join(folder, 'card.json'))
    return Boolean(legacy && legacy.id === id)
  }
  const source = await readFile(markdown, 'utf8')
  if (!source.startsWith(CARD_META_START)) return false
  const end = source.indexOf(CARD_META_END, CARD_META_START.length)
  if (end < 0) return false
  try {
    const metadata = JSON.parse(source.slice(CARD_META_START.length, end))
    return Boolean(metadata && metadata.id === id)
  } catch (_error) {
    return false
  }
}

async function main() {
  if (!data || !existsSync(data)) {
    record('数据根', false, data || '(未提供)')
    return finish()
  }
  record('数据根', true, data)

  const versionFile = join(data, '.data-version')
  record('数据版本文件', existsSync(versionFile), existsSync(versionFile) ? (await readFile(versionFile, 'utf8')).trim() : '缺失')

  // 归档索引 + 副本存在性（索引跟着归档根走，路径存相对值）；归档根由 --archive 显式给出。
  const archiveArg = argOf('--archive', '')
  const archiveRoot = archiveArg ? resolve(archiveArg) : ''
  if (!archiveRoot) {
    record('归档索引', true, '未指定 --archive，跳过')
  } else {
    const index = await readJson(join(archiveRoot, '.archive', 'index.json'))
    if (index) {
      const entries = Object.values(index.docs || {})
      record('归档索引', true, entries.length + ' 个文档 · ' + archiveRoot)
      let missing = 0
      for (const entry of entries.slice(0, 200)) {
        if (!entry || !entry.relPath) continue
        if (entry.status === 'superseded') continue
        if (!existsSync(join(archiveRoot, entry.relPath))) missing += 1
      }
      record('归档副本存在性', missing === 0, missing === 0 ? '抽样通过' : missing + ' 个副本丢失')
    } else {
      record('归档索引', !existsSync(join(archiveRoot, '.archive')), existsSync(join(archiveRoot, '.archive')) ? '存在但解析失败' : '尚未使用')
    }
  }

  // 项目问题卡片
  const issuesRoot = join(data, 'evolution', 'issues')
  const issueDirs = existsSync(issuesRoot)
    ? (await readdir(issuesRoot, { withFileTypes: true })).filter(entry => entry.isDirectory())
    : []
  let invalidIssues = 0
  for (const entry of issueDirs) {
    if (!(await validIssueCard(join(issuesRoot, entry.name), entry.name))) invalidIssues += 1
  }
  record('项目问题卡片', invalidIssues === 0,
    issueDirs.length ? `${issueDirs.length - invalidIssues} 张可读 / ${issueDirs.length} 张` : '尚未创建')

  // AI 使用复盘卡片：配置和每张卡片的元数据都必须可解析，正文必须存在
  const reviewsRoot = join(data, 'evolution', 'reviews')
  if (!existsSync(reviewsRoot)) {
    record('AI 使用复盘卡片', true, '尚未创建')
  } else {
    const config = await readJson(join(reviewsRoot, 'config.json'))
    const cards = (await readdir(reviewsRoot))
      .filter(name => name.endsWith('.json') && name !== 'config.json')
    let invalidReviews = 0
    for (const name of cards) {
      const meta = await readJson(join(reviewsRoot, name))
      if (!meta || !meta.id || !meta.textFile || !existsSync(join(reviewsRoot, meta.textFile))) invalidReviews += 1
    }
    const configOk = !existsSync(join(reviewsRoot, 'config.json')) || Boolean(config)
    record('AI 使用复盘卡片', configOk && invalidReviews === 0,
      configOk ? `${cards.length - invalidReviews} 张可读 / ${cards.length} 张` : 'config.json 解析失败')
  }

  // 发布记录
  const manifest = await readJson(join(data, 'release', 'manifest.json'))
  record('发布记录', Boolean(manifest), manifest && manifest.host ? manifest.host.desktopVersion : '缺失')

  // 备份与候选
  const backups = existsSync(join(data, 'evolution', 'backups')) ? (await readdir(join(data, 'evolution', 'backups'))).filter((name) => /^\d{8}-\d{6}$/.test(name)) : []
  record('profile 备份', backups.length > 0, backups.length + ' 份' + (backups.length > 0 ? '，最近 ' + backups.sort().pop() : ''))

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const dailyDirs = [
    ...['work', 'study'].map(scope => join(data, 'reports', scope, 'daily', day)),
    join(data, 'reports', 'daily', day),
    join(data, 'daily-report', day),
  ]
  const hasReport = (await Promise.all(dailyDirs.map(async dir =>
    (await readdir(dir, { withFileTypes: true }).catch(() => [])).some(entry => entry.isFile() && entry.name.endsWith('.md'))
  ))).some(Boolean)
  record('今日日报', true, hasReport ? '存在' : '尚未生成')

  // 目录可读；documents、archive、daily-report 为旧数据目录，保留检查以支持恢复。
  for (const dir of ['documents', 'archive', 'reports', 'daily-report', 'evolution', 'logs']) {
    const path = join(data, dir)
    if (!existsSync(path)) {
      record('目录 ' + dir, true, '尚未创建')
      continue
    }
    const info = await stat(path)
    record('目录 ' + dir, info.isDirectory(), info.isDirectory() ? 'ok' : '不是目录')
  }
  finish()
}

function finish() {
  const failed = checks.filter((check) => !check.ok)
  const summary = { ok: failed.length === 0, data, checkedAt: new Date().toISOString(), total: checks.length, failed: failed.length, checks }
  if (asJson) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  } else {
    for (const check of checks) console.log((check.ok ? 'ok   ' : 'FAIL ') + check.name + (check.detail ? '  (' + check.detail + ')' : ''))
    console.log('---')
    console.log(failed.length === 0 ? '全部通过（' + checks.length + ' 项）' : failed.length + ' 项失败 / 共 ' + checks.length + ' 项')
  }
  process.exit(summary.ok ? 0 : 1)
}

await main()
