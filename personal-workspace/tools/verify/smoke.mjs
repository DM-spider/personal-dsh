#!/usr/bin/env node
/**
 * 端到端冒烟测试：直接打插件的真实 HTTP 接口，断言返回形状。
 *
 * 它不替代业务测试，作用是在每次改动或重启后快速回答一个问题：
 * "插件现在还活着、接口还认人吗？"
 *
 * 飞书工作台已卸载；源码保留，装回时才会跑飞书这一项。
 *
 * 用法：node smoke.mjs --base http://127.0.0.1:59916 [--data <数据根>] [--json]
 * 退出码：0 全通过；1 有失败项。
 */
const args = process.argv.slice(2)
function argOf(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (argOf('--base', process.env.DSH_WEB_URL || '')).replace(/\/+$/, '')
const asJson = args.includes('--json')

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: String(detail || '') })
}

async function call(method, path, body) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch (_error) {
      json = null
    }
    return { status: res.status, json, text }
  } catch (error) {
    return { status: 0, json: null, text: String((error && error.message) || error) }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  if (!base) {
    console.error('缺少 --base（或设置 DSH_WEB_URL）')
    process.exit(1)
  }

  // 1) 飞书：工作台已卸载时返回 404，记为跳过；装回时校验状态字段
  const feishu = await call('GET', '/feishu-lab/feishu/state')
  if (feishu.status === 404) {
    record('飞书 · 未安装（跳过）', true, '404')
  } else {
    record('飞书 · /state', feishu.status === 200 && feishu.json && typeof feishu.json.running === 'boolean',
      feishu.status === 200 ? 'running=' + feishu.json.running + ' locked=' + feishu.json.locked : 'HTTP ' + feishu.status)
  }

  // 2) 归档：状态接口返回来源表
  const archive = await call('GET', '/archive/status')
  const archiveOk = archive.status === 200 && archive.json && Array.isArray(archive.json.sources)
  record('归档 · /status', archiveOk, archiveOk ? 'sources=' + archive.json.sources.length + ' files=' + archive.json.fileCount : 'HTTP ' + archive.status)

  // 3) 归档：只读预览必须不写索引（用配置里的第一个来源）
  if (archiveOk && archive.json.sources.length > 0) {
    const source = archive.json.sources[0]
    const preview = await call('POST', '/archive/preview', { sources: [{ id: source.id, path: source.path }] })
    const previewOk = preview.status === 200 && preview.json && preview.json.dryRun === true && typeof preview.json.count === 'number'
    record('归档 · /preview', previewOk, previewOk ? 'count=' + preview.json.count + ' errors=' + (preview.json.errors || []).length : 'HTTP ' + preview.status)
  } else {
    record('归档 · /preview', false, '没有可用来源，跳过')
  }

  // 4) 报告：日 / 周 / 月三种周期的状态接口
  for (const period of ['daily', 'weekly', 'monthly']) {
    const report = await call('GET', '/report/status?period=' + period)
    const ok = report.status === 200 && report.json && report.json.ok === true && report.json.period === period && Array.isArray(report.json.drafts)
    record('报告 · /status ' + period, ok, ok ? 'hasReport=' + report.json.hasReport + ' drafts=' + report.json.drafts.length : 'HTTP ' + report.status)
  }

  // 4b) 报告批注：空列表也要返回数组和当前稿信息
  const annotations = await call('GET', '/report/annotations?scope=work&period=weekly')
  const annotationsOk = annotations.status === 200 && annotations.json && annotations.json.ok === true && Array.isArray(annotations.json.items)
  record('报告 · /annotations weekly', annotationsOk,
    annotationsOk ? 'items=' + annotations.json.items.length + ' draft=' + ((annotations.json.draft && annotations.json.draft.name) || '无') : 'HTTP ' + annotations.status + ' ' + annotations.text.slice(0, 120))

  // 5) 自进化：状态接口
  const evolution = await call('GET', '/evolution/status')
  const evolutionOk = evolution.status === 200 && evolution.json && evolution.json.ok === true && Array.isArray(evolution.json.items)
  record('自进化 · /status', evolutionOk, evolutionOk ? 'items=' + evolution.json.items.length : 'HTTP ' + evolution.status)

  // 6) 自进化：确定性验证必须全过
  const verify = await call('POST', '/evolution/verify', {})
  const verifyOk = verify.status === 200 && verify.json && verify.json.ok === true
  record('自进化 · /verify', verifyOk, verifyOk ? verify.json.total + ' 项' : 'failed=' + (verify.json && verify.json.failed))

  // 7) 自进化：没有成功尝试时，发布记录必须拒绝
  const release = await call('POST', '/evolution/release', { id: '__smoke_unknown__' })
  const releaseOk = release.status === 200 && release.json && release.json.ok === false
  record('自进化 · /release 拒绝未知条目', releaseOk, releaseOk ? release.json.error : 'HTTP ' + release.status)

  const failed = checks.filter((check) => !check.ok)
  const summary = { ok: failed.length === 0, base, checkedAt: new Date().toISOString(), total: checks.length, failed: failed.length, checks }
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
