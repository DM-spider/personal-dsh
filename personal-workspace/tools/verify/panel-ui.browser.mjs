/** 用真实 React 与浏览器验证面板，只使用虚构接口数据。
 * NODE_PATH 指向 Playwright，--deps 指向包含 react/react-dom 的临时依赖目录。
 * 运行：node panel-ui.browser.mjs --deps <依赖目录> [--output <截图目录>]
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const arg = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const root = fileURLToPath(new URL('../../', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const dependencies = createRequire(resolve(arg('--deps', root), 'package.json'))
const { chromium } = require('playwright')
const assets = {
  '/react.js': join(dirname(dependencies.resolve('react/package.json')), 'umd/react.development.js'),
  '/react-dom.js': join(dirname(dependencies.resolve('react-dom/package.json')), 'umd/react-dom.development.js'),
  '/session.js': join(root, 'packages/plugin-session-sync/client.js'),
  '/report.js': join(root, 'packages/plugin-daily-report/client.js'),
  '/evolution.js': join(root, 'packages/plugin-evolution/client.js'),
}
const sessionCode = await readFile(assets['/session.js'], 'utf8')
const reportCode = await readFile(assets['/report.js'], 'utf8')
const primitives = code => code.slice(code.indexOf('    // 共享面板组件：'), code.indexOf('    // 共享面板组件结束。'))
assert.equal(primitives(sessionCode), primitives(reportCode), 'independent bundles must use the same panel primitives')
assert.equal(primitives(sessionCode), primitives(await readFile(assets['/evolution.js'], 'utf8')), 'evolution uses the same bundled primitives')
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}body{font-family:system-ui,"Microsoft YaHei",sans-serif}</style>
<div id="root"></div><script src="/react.js"></script><script src="/react-dom.js"></script><script>
window.panels={};window.navEntries={};window.__ModuleLoader__={load(spec){spec.factory(()=>React).apply({slots:{inject(name,fn){fn()},register(slot,render){if(slot.name==='main')panels[slot.key]=render;if(slot.name==='workspace.nav.entry')navEntries[slot.id]={id:slot.id,label:slot.label,order:slot.order};return()=>{}}}})}};
let mountToken=0;const root=ReactDOM.createRoot(document.getElementById('root'));window.mount=key=>ReactDOM.flushSync(()=>root.render(React.createElement(React.Fragment,{key:key+':'+(++mountToken)},panels[key]())));
</script><script src="/session.js"></script><script src="/report.js"></script><script src="/evolution.js"></script></html>`
const server = createServer(async (req, res) => {
  try {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8')
    res.end(req.url === '/' ? html : assets[req.url] ? await readFile(assets[req.url]) : '')
  } catch { res.writeHead(500); res.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const output = resolve(repoRoot, arg('--output', '.fixtures/panel-ui-screenshots'))
await mkdir(output, { recursive: true })
let checks = 0
const now = Date.now()
const config = {
  role: 'uploader', deviceId: 'pc-b', windowDays: 7, repository: 'D:\\SessionArchive', projectRoot: 'D:\\WorkingSet', cron: '*/30 * * * *', enabled: false,
  sources: [{ kind: 'dsh', path: '', enabled: true }, { kind: 'codex', path: 'C:\\AgentData\\codex', enabled: true }, { kind: 'workbuddy', path: 'C:\\AgentData\\buddy', enabled: true }],
}
let sync = { ok: true, config, devices: [{ deviceId: 'pc-b', scannedThrough: now, errors: [] }], pendingMessages: 2,
  last: { ok: true, role: 'uploader', endedAt: now, sessions: 3, messages: 12 }, repository: { branch: 'main' }, repositoryError: null }
let posts = []
const runConfigs = []
const page = await browser.newPage({ viewport: { width: 1100, height: 980 } })
const errors = []
const httpErrors = []
const holds = []
const holdAPI = (path, matches = () => true, response) => {
  let started, release
  const entered = new Promise(resolve => { started = resolve })
  const resumed = new Promise(resolve => { release = resolve })
  holds.push({ path, matches, started, resumed, response })
  return { entered, release }
}
const reply = async (route, response) => {
  const request = route.request()
  const index = holds.findIndex(hold => new URL(request.url()).pathname === hold.path && hold.matches(request))
  if (index !== -1) {
    const [hold] = holds.splice(index, 1)
    hold.started()
    await hold.resumed
    response = hold.response || response
  }
  return route.fulfill(response)
}
const reportSchedules = {}
const reportProjects = [
  { id: 'p1', name: '项目甲', scope: 'work', paths: ['D:\\WorkingSet\\项目甲'] },
  { id: 'p2', name: '项目乙', scope: 'study', paths: ['D:\\WorkingSet\\项目乙'] },
]
let reportProjectRoots = {}
let reportProjectPaths = []
const reportProjectSchedules = new Map()
const reportGenerateAllPosts = []
const projectNameOfPath = path => path.split(/[\\/]/).filter(Boolean).pop() || path
const projectScheduleFor = path => reportProjectSchedules.get(path) || { enabled: false, cron: '0 1 * * 1' }
const reportProjectTextFor = project => '# 项目周报\n\n**项目：** ' + project.name + '  \n**周报周期：** 2026 年 11 月 16 日—11 月 20 日  \n**提交时间：** 2026 年 11 月 20 日 17:00  \n\n## 一、本周工作与进展\n\n### ' + project.name + '：完成登录联调\n\n1. 完成登录接口联调。\n2. 补齐管理员权限校验。\n'
const reportConfigPosts = []
let reviewSchedule = { enabled: false, cron: '0 20 * * 0', period: 'weekly', nextRunAt: null }
let reviewResults = []
let reviewRoot = 'D:\\AgentData\\evolution\\reviews'
const reviewPosts = []
const itemPosts = []
let issueRoot = 'D:\\WorkspaceData\\evolution\\issues'
const issueConfigPosts = []
let failReportConfig = false
let reportAnnotations = []
const annotationPosts = []
let revisionText = null
let studyAnnotations = null
let revisionFails = false
const revisionPosts = []
const evolutionItems = [
  {
    id: 'e1',
    title: '让长报告的批注保持阅读上下文',
    area: '报告',
    body: '阅读长报告时需要就地留下意见。\n保留选中的原句，保存后继续阅读。',
    createdAt: '2026-11-14T10:00:00.000Z',
    attachments: [{ id: 'a1', name: '长报告.png', mime: 'image/png', file: 'mock.png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==' }],
  },
  { id: 'e2', title: '检查异常来源并保留人工解决结果', area: '会话同步', body: '记录来源不明确的历史会话。', createdAt: '2026-11-13T10:00:00.000Z', attachments: [] },
  { id: 'e3', title: '统一工作台入口', area: '工作台', body: '入口已统一。', createdAt: '2026-11-12T10:00:00.000Z', attachments: [] },
]
let evolution = structuredClone(evolutionItems)
let failItemSave = false
page.on('pageerror', error => errors.push(error.message))
page.on('console', message => {
  if (message.type() === 'error' && !/^Failed to load resource:.*400 \(Bad Request\)$/.test(message.text())) errors.push(message.text())
})
page.on('response', response => { if (response.status() >= 400) httpErrors.push({ path: new URL(response.url()).pathname, status: response.status() }) })
await page.route('**/session-sync/**', async route => {
  const request = route.request(), path = new URL(request.url()).pathname
  if (request.method() === 'POST') posts.push({ path, body: request.postDataJSON() })
  if (path.endsWith('/config')) {
    const patch = request.postDataJSON()
    if (patch.cron === 'invalid') return reply(route, { status: 400, json: { ok: false, error: 'cron 表达式不合法' } })
    if (patch.repository === 'bad-path') return reply(route, { status: 400, json: { ok: false, error: '会话仓库必须是绝对地址' } })
    if (patch.sources) patch.sources = patch.sources.map(source => source.kind ? source : { ...source, kind: 'claude' })
    sync.config = { ...sync.config, ...patch }
    return reply(route, { json: { ok: true, config: sync.config } })
  }
  if (path.endsWith('/run')) { runConfigs.push(structuredClone(sync.config)); return reply(route, { json: { ok: true, message: '同步完成' } }) }
  return reply(route, { json: { ...sync, nextAt: sync.config.enabled ? now + 600_000 : null } })
})
await page.route('**/report/**', async route => {
  const url = new URL(route.request().url()), scope = url.searchParams.get('scope') || 'work', period = url.searchParams.get('period') || 'daily'
  if (url.pathname.startsWith('/report/interaction-review/')) {
    const action = url.pathname.split('/').at(-1)
    if (action === 'generate') {
      const body = route.request().postDataJSON()
      reviewPosts.push({ action, ...body })
      const id = 'review-' + (reviewResults.length + 1)
      const monthly = body.period === 'monthly'
      reviewResults.unshift({
        id,
        period: body.period,
        range: monthly
          ? { start: Date.parse('2026-10-15T00:00:00+08:00'), end: Date.parse('2026-11-14T23:59:59+08:00') }
          : { start: Date.parse('2026-11-07T00:00:00+08:00'), end: Date.parse('2026-11-14T23:59:59+08:00') },
        title: monthly ? '2026-10-15 至 2026-11-14 月复盘' : '2026-11-07 至 2026-11-14 周复盘',
        generatedAt: new Date(now - (reviewResults.length * 60000)).toISOString(),
        trigger: 'manual',
        sessions: 3,
        turns: 6,
        sampled: false,
        incomplete: false,
        text: '# AI 使用复盘\n## 可以改善的地方\n先说明验收标准，减少往返确认\n## 下次可以这样提问\n先写目标、边界和验收方式。',
        references: [{ number: 1, id: 'human-1', source: 'codex', title: '讨论需求表达', origin: 'human' }],
      })
    }
    if (action === 'remove') {
      const body = route.request().postDataJSON()
      reviewPosts.push({ action, ...body })
      reviewResults = reviewResults.filter(item => item.id !== body.id)
      return reply(route, { json: { ok: true, id: body.id } })
    }
    if (action === 'config') {
      const patch = route.request().postDataJSON()
      reviewPosts.push({ action, ...patch })
      if (patch.cron === 'invalid') return reply(route, { json: { ok: false, error: '请填写有效的五段式 cron 表达式' } })
      if (patch.reviewsRoot === 'relative\\reviews') return reply(route, { json: { ok: false, error: '请填写复盘保存位置的绝对路径' } })
      reviewSchedule = { ...reviewSchedule, ...patch }
      if (Object.hasOwn(patch, 'reviewsRoot')) reviewRoot = patch.reviewsRoot || 'D:\\AgentData\\evolution\\reviews'
      reviewSchedule.nextRunAt = reviewSchedule.enabled ? now + 600_000 : null
    }
    return reply(route, { json: { ok: true, schedule: reviewSchedule, results: reviewResults, reviewRoot, storageError: null, lastError: null, running: false } })
  }
  if (url.pathname === '/report/revise') {
    revisionPosts.push(route.request().postDataJSON())
    if (revisionFails) return reply(route, { json: { ok: false, message: '修改失败，原文和批注已保留' } })
    const pending = reportAnnotations.filter(item => item.status !== 'resolved')
    pending.forEach(item => { item.status = 'resolved' })
    revisionText = '# 工作日报\n### 项目甲：整理完成\n1. 完成项目功能。\n\n产出：已按批注整理。'
    return reply(route, { json: { ok: true, used: pending.length } })
  }
  if (url.pathname === '/report/annotations/edit') {
    const body = route.request().postDataJSON()
    const item = reportAnnotations.find(item => item.id === body.id)
    Object.assign(item, body)
    return reply(route, { json: { ok: true, item } })
  }
  if (url.pathname === '/report/annotations/remove') {
    const body = route.request().postDataJSON()
    reportAnnotations = reportAnnotations.filter(item => item.id !== body.id)
    return reply(route, { json: { ok: true } })
  }
  if (url.pathname === '/report/annotations') {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      annotationPosts.push(body)
      reportAnnotations.push({ ...body, id: 'note-' + annotationPosts.length, createdAt: new Date(now).toISOString() })
    }
    return reply(route, { json: { ok: true, items: reportAnnotations, draftSha: 'mock' } })
  }
  if (url.pathname === '/report/generate-all') {
    const body = route.request().postDataJSON()
    reportGenerateAllPosts.push(body)
    const key = body.key || '2026-10-26'
    const results = reportProjectPaths.map(entry => {
      entry.hasReport = true
      return { project: { path: entry.path, name: entry.name, sourceName: entry.sourceName }, ok: true, name: 'draft.md' }
    })
    return reply(route, { json: { ok: true, key, generated: results.length, failed: 0, results } })
  }
  if (url.pathname === '/report/generate' && scope === 'project') {
    const body = route.request().postDataJSON()
    const entry = reportProjectPaths.find(item => item.path === body.project)
    if (entry) entry.hasReport = true
    return reply(route, { json: { ok: true, scope: 'project', period: 'weekly', key: body.key || '2026-10-26' } })
  }
  if (url.pathname === '/report/config') {
    const body = route.request().postDataJSON()
    reportConfigPosts.push(body)
    if (failReportConfig) return reply(route, { json: { ok: false, message: '模拟项目保存失败，请重试' } })
    if (body.projectRoots) reportProjectRoots = { ...reportProjectRoots, ...body.projectRoots }
    if (body.projectReports) {
      const existing = new Map(reportProjectPaths.map(item => [item.path, item]))
      reportProjectPaths = body.projectReports.map(row => {
        const path = typeof row === 'string' ? row : row.path
        const previous = existing.get(path)
        const name = (row && typeof row === 'object' && row.name) || previous?.name || projectNameOfPath(path)
        return { path, name, sourceName: projectNameOfPath(path), hasReport: Boolean(previous?.hasReport) }
      })
    }
    const patch = body.schedule
    if (patch && patch.scope === 'project') {
      const current = projectScheduleFor(patch.project)
      reportProjectSchedules.set(patch.project, {
        enabled: patch.enabled === undefined ? current.enabled : patch.enabled,
        cron: patch.cron || current.cron,
      })
    } else if (patch) {
      reportSchedules[patch.scope + ':' + patch.period] = { ...patch, nextRunAt: patch.enabled ? now + 600_000 : null }
    }
    return reply(route, { json: { ok: true } })
  }
  const currentProject = scope === 'project' ? reportProjectPaths.find(item => item.path === url.searchParams.get('project')) || null : null
  const projectSchedule = projectScheduleFor(currentProject?.path || '')
  const task = scope === 'project'
    ? { ...projectSchedule, nextRunAt: projectSchedule.enabled ? now + 600_000 : null }
    : reportSchedules[scope + ':' + period] || { enabled: false, cron: '30 19 * * *' }
  const currentKey = { daily: '2026-11-01', weekly: '2026-10-26', monthly: '2026-11' }[period]
  const key = url.searchParams.get('key') || currentKey
  const isCurrent = key === currentKey
  const hasReport = scope === 'project' ? Boolean(currentProject?.hasReport) : true
  const projectText = currentProject && currentProject.hasReport ? reportProjectTextFor(currentProject) : null
  await reply(route, { json: { ok: true, scope, period, key, isCurrent, hasReport, sha: 'mock', project: currentProject ? { path: currentProject.path, name: currentProject.name, sourceName: currentProject.sourceName } : null,
    annotations: scope === 'study' && studyAnnotations ? studyAnnotations : reportAnnotations,
    prevKey: { daily: '2026-10-31', weekly: '2026-10-19', monthly: '2026-10' }[period], nextKey: isCurrent ? null : currentKey,
    shortLabel: { text: key, weekday: period === 'daily' ? '星期日' : null }, drafts: hasReport ? [{ at: now }] : [], text: scope === 'project' ? projectText : revisionText || '# 2026年11月1日 工作日报\n## 今天做了什么\n- 完成项目功能\n## 进行中\n- 验证界面',
    filePath: scope === 'project'
      ? (currentProject ? 'D:\\Reports\\projects\\' + currentProject.name + '\\weekly\\' + key + '\\draft.md' : null)
      : 'D:\\Reports\\' + scope + '\\' + period + '\\' + key + '\\draft.md',
    config: { schedule: task, schedules: { work: { daily: reportSchedules['work:daily'] || task }, study: { daily: reportSchedules['study:daily'] || task } },
      projects: reportProjects, projectRoots: reportProjectRoots,
      projectReports: reportProjectPaths.map(item => ({ ...item, readable: true })),
      sources: [{ id: 'dsh', kind: 'dsh', builtin: true, readable: true }, { id: 'sync', kind: 'sync', path: 'D:\\SessionArchive', readable: true }, { id: 'workbuddy', kind: 'workbuddy', path: 'D:\\WorkBuddy', enabled: false, readable: true }], outputs: [{ path: 'D:\\Reports', primary: true, readable: true }] },
    meta: scope === 'project'
      ? (hasReport ? { dailies: { used: ['2026-11-16', '2026-11-18'], absent: [], missing: [] }, durationMs: 800 } : null)
      : { stats: { sessions: 3, errors: 0 }, counts: { dsh: 1, codex: 2 }, durationMs: 1200 },
  } })
})
await page.route('**/evolution/**', async route => {
  const path = new URL(route.request().url()).pathname
  if (path.endsWith('/config')) {
    const body = route.request().postDataJSON()
    issueConfigPosts.push(body)
    if (body.issueRoot === 'relative\\issues') return reply(route, { json: { ok: false, error: '请填写保存位置的绝对路径' } })
    issueRoot = body.issueRoot || 'D:\\WorkspaceData\\evolution\\issues'
    return reply(route, { json: { ok: true, issueRoot, items: evolution, errors: [] } })
  }
  if (path.endsWith('/item')) {
    const body = route.request().postDataJSON()
    itemPosts.push(body)
    if (failItemSave) return reply(route, { json: { ok: false, error: 'mock-save-failed' } })
    let item = evolution.find(item => item.id === body.id)
    if (body.action === 'remove') {
      evolution = evolution.filter(entry => entry !== item)
      return reply(route, { json: { ok: true } })
    }
    if (body.action === 'save' && !item) {
      item = {
        ...body,
        id: 'manual-' + itemPosts.length,
        createdAt: new Date(now).toISOString(),
        attachments: [],
      }
      evolution.unshift(item)
    }
    if (body.action === 'save' && item) {
      const kept = item.attachments.filter(attachment => (body.keepAttachments || []).includes(attachment.id))
      const added = (body.images || []).map((image, index) => ({
        id: 'image-' + itemPosts.length + '-' + index,
        name: image.name,
        mime: image.mime,
        file: 'mock-' + index + '.png',
        url: image.data,
      }))
      item = { ...item, ...body, attachments: [...kept, ...added] }
      evolution = evolution.map(entry => entry.id === item.id ? item : entry)
    }
    return reply(route, { json: { ok: true, item } })
  }
  if (path.endsWith('/export')) return reply(route, { json: { ok: true, path: 'D:\\WorkspaceData\\evolution\\项目问题清单.md', count: evolution.length } })
  return reply(route, { json: {
    ok: true,
    projectName: 'PersonalDeepSeekHarness',
    issueRoot,
    items: evolution,
    errors: [],
  } })
})
const check = async (name, operation) => { await operation(); checks += 1; console.log('PASS ' + name) }
const mount = async key => { await page.evaluate(key => window.mount(key), key); await page.getByRole('heading', { level: 1 }).waitFor() }
const configAction = async action => {
  const response = page.waitForResponse(response => response.url().endsWith('/session-sync/config') && response.request().method() === 'POST')
  await action()
  const result = await (await response).json()
  await page.waitForFunction(() => !document.querySelector('#sync-role')?.disabled)
  return result
}
try {
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await check('both panels mount with one consistent page title and section layout', async () => {
    for (const key of ['daily-report', 'session-sync']) {
      await mount(key)
      await page.getByRole('heading', { name: '定时任务', exact: true }).waitFor()
      assert.equal(await page.locator('h1').count(), 1)
      assert.equal(await page.locator('header button').first().evaluate(node => getComputedStyle(node).height), '38px')
      assert.equal(await page.locator('h1').evaluate(node => getComputedStyle(node).fontSize), '26px')
      assert.equal(await page.locator('section').first().evaluate(node => getComputedStyle(node).borderRadius), '14px')
      assert.equal(await page.locator('.pw-panel [title]').count(), 0)
      await page.screenshot({ path: join(output, key + '.png'), fullPage: true })
    }
  })
  await check('all panels register PDSH entries in plugin order', async () => {
    const entries = await page.evaluate(() => Object.values(window.navEntries).map(({ id, label, order }) => ({ id, label, order })).sort((a, b) => a.order - b.order))
    assert.deepEqual(entries, [
      { id: 'daily-report', label: '报告', order: 40 },
      { id: 'session-sync', label: '会话', order: 50 },
      { id: 'evolution', label: '改进', order: 60 },
    ])
  })
  await check('sources use only add/remove controls and keep the schedule switch', async () => {
    await page.getByRole('heading', { name: '同步设置', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '保存设置', exact: true }).count(), 0)
    assert.equal(await page.locator('details').count(), 0)
    assert.equal(await page.getByLabel('项目根目录', { exact: true }).count(), 0)
    assert.equal(await page.getByLabel('设备标识', { exact: true }).count(), 0)
    await page.locator('.pw-sync-settings').getByText(config.repository, { exact: true }).waitFor()
    await page.getByText(config.sources[1].path, { exact: true }).waitFor()
    await page.getByPlaceholder('填写会话目录').focus()
    assert.equal(await page.getByPlaceholder('填写会话目录').evaluate(node => getComputedStyle(node).outlineStyle), 'none')
    const repositoryField = page.locator('.pw-sync-repository .pw-path-field')
    const sourceField = page.locator('.pw-sync-sources .pw-path-field').first()
    const repositorySurface = await repositoryField.evaluate(node => getComputedStyle(node).backgroundColor)
    const sourceSurface = await sourceField.evaluate(node => getComputedStyle(node).backgroundColor)
    assert.equal(repositorySurface, sourceSurface)
    assert.ok(Math.abs((await repositoryField.boundingBox()).x - (await sourceField.boundingBox()).x) <= 1, 'repository and source paths share the same left edge')
    await page.getByPlaceholder('填写会话目录').blur()
    assert.equal(await page.getByRole('heading', { name: '本机与仓库', exact: true }).count(), 0)
    const wideFields = await page.locator('.pw-sync-form .pw-sync-field').evaluateAll(nodes => nodes.map(node => {
      const label = node.children[0].getBoundingClientRect()
      const control = node.children[1].getBoundingClientRect()
      return { gap: control.left - label.right, centerDelta: Math.abs(label.top + label.height / 2 - (control.top + control.height / 2)), stacked: control.top >= label.bottom - 1 }
    }))
    assert.equal(wideFields.length, 2, 'uploader settings keep role and range in the compact field grid')
    wideFields.forEach((row, index) => {
      assert.equal(row.stacked, false, 'wide windows keep label ' + index + ' beside its control')
      assert.ok(row.gap >= 12, 'label ' + index + ' keeps its distance from the control: ' + row.gap)
      assert.ok(row.centerDelta <= 2, 'label ' + index + ' centers on its own control: ' + row.centerDelta)
    })
    await page.locator('.pw-sync-settings').screenshot({ path: join(output, 'session-uploader-settings.png') })
    assert.equal(await page.locator('.pw-sync-sources .pw-path-row [role="switch"]').count(), 0)
    assert.equal(await page.getByRole('switch', { name: '定时同步', exact: true }).count(), 1)
    await configAction(() => page.getByRole('button', { name: '移除 Codex', exact: true }).click({ force: true }))
    assert.equal(await page.getByText(config.sources[1].path, { exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '立即上传' }).isDisabled(), false)
    assert.equal(await page.getByRole('button', { name: '取消修改', exact: true }).count(), 0)
    assert.equal(sync.config.deviceId, 'pc-b', 'saving settings preserves the automatic device identity')
    assert.equal(sync.config.sources.length, 2)
    assert.equal(sync.config.sources.find(source => source.kind === 'workbuddy').enabled, true)
  })
  await check('source paths are saved by explicit add/remove actions', async () => {
    assert.equal(await page.getByLabel('新增来源 Agent').count(), 0)
    assert.equal(await page.locator('.pw-sync-sources .pw-path-row > span').filter({ hasText: /^(DSH|Codex|Claude Code|WorkBuddy)$/ }).count(), 0)
    await page.getByPlaceholder('填写会话目录').fill('E:\\CustomChats')
    await configAction(() => page.locator('.pw-sync-sources').getByRole('button', { name: '添加', exact: true }).click())
    assert.ok(sync.config.sources.some(source => source.path === 'E:\\CustomChats'))
    await page.getByText('E:\\CustomChats', { exact: true }).waitFor()
    await configAction(() => page.getByRole('button', { name: '移除 Claude Code', exact: true }).click({ force: true }))
    assert.equal(sync.config.sources.length, 2)
    assert.equal(await page.getByRole('button', { name: '立即上传' }).isDisabled(), false)
  })
  await check('upload uses actual project folders without a category form', async () => {
    const before = posts.length
    assert.equal(await page.getByRole('heading', { name: '项目分类', exact: true }).count(), 0)
    assert.equal(await page.getByLabel('本机分类根目录', { exact: true }).count(), 0)
    await page.getByText('上传时按会话的实际项目文件夹归档', { exact: true }).waitFor()
    for (const width of [1200, 760, 420]) {
      await page.setViewportSize({ width, height: 980 })
      await page.locator('.pw-sync-settings').screenshot({ path: join(output, 'session-upload-settings-' + width + '.png') })
      assert.equal(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true)
    }
    assert.equal(posts.length, before)
  })
  await check('changing the timer writes only schedule fields, with visible validation errors', async () => {
    posts = []
    await configAction(() => page.getByRole('switch', { name: '定时同步', exact: true }).click())
    await page.waitForFunction(() => document.querySelector('[aria-label="定时同步"]').getAttribute('aria-checked') === 'true')
    assert.deepEqual(Object.keys(posts[0].body).sort(), ['cron', 'enabled'])
    await page.getByLabel('cron 表达式', { exact: true }).fill('invalid')
    await page.getByLabel('cron 表达式', { exact: true }).press('Enter')
    await page.getByRole('status').filter({ hasText: 'cron 表达式不合法' }).waitFor()
    assert.equal(sync.config.cron, '*/30 * * * *')
  })
  await check('collector view describes collection and hides uploader-only counters and fields', async () => {
    assert.deepEqual(await page.locator('#sync-role option').allTextContents(), ['收集端', '上传端'])
    await configAction(() => page.getByLabel('本机角色', { exact: true }).selectOption('collector'))
    await page.getByRole('button', { name: '立即拉取', exact: true }).waitFor()
    await page.waitForFunction(() => !document.querySelector('#sync-role')?.disabled)
    assert.equal(await page.getByRole('heading', { name: '上传端采集进度', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '保存设置', exact: true }).count(), 0)
    assert.equal(sync.config.role, 'collector')
    assert.equal(await page.getByLabel('项目根目录', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('heading', { name: '会话来源' }).count(), 0)
    assert.equal(await page.getByText('新增消息', { exact: true }).count(), 0)
    await page.screenshot({ path: join(output, 'session-collector.png'), fullPage: true })
  })
  await check('report starts on the document, can collapse, and shows the editor in view on narrow windows', async () => {
    await page.setViewportSize({ width: 1440, height: 980 })
    await mount('daily-report')
    await page.locator('.pw-rep-doc').waitFor()
    for (const width of [1440, 440]) {
      await page.setViewportSize({ width, height: 980 })
      const body = page.locator('.pw-rep-body')
      const record = page.locator('.pw-record').filter({ has: page.locator('.pw-report-file') })
      const expandedPath = await page.locator('.pw-report-file').boundingBox()
      const divider = await body.boundingBox()
      const recordBox = await record.boundingBox()
      assert.equal(await body.evaluate(node => getComputedStyle(node).borderTopStyle), 'solid')
      assert.ok(Math.abs(divider.x - expandedPath.x) <= 1, 'divider aligns with the path')
      assert.ok(divider.x > recordBox.x + 12 && divider.x + divider.width < recordBox.x + recordBox.width - 12, 'divider leaves space at both card edges')
      await page.getByRole('button', { name: '收起', exact: true }).click()
      const collapsedPath = await page.locator('.pw-report-file').boundingBox()
      const collapsedCard = await record.boundingBox()
      assert.ok(Math.abs(expandedPath.y - collapsedPath.y) <= 1, 'collapse preserves path position')
      assert.ok(Math.abs(collapsedCard.y + collapsedCard.height - divider.y) <= 3, 'collapsed border aligns with divider')
      await page.getByRole('button', { name: '预览', exact: true }).click()
    }
    await page.setViewportSize({ width: 1440, height: 980 })
    await page.getByRole('button', { name: '收起', exact: true }).click()
    assert.equal(await page.locator('.pw-rep-doc').count(), 0, 'document can be collapsed')
    if (await page.getByRole('button', { name: '预览', exact: true }).count()) await page.getByRole('button', { name: '预览', exact: true }).click()
    await page.locator('.pw-rep-doc').waitFor()
    assert.equal(await page.getByRole('button', { name: '收起', exact: true }).count(), 1)
    assert.equal(await page.locator('.pw-rep-preview').evaluate(node => node.scrollHeight <= node.clientHeight + 1), true, 'document has no nested scroll')
    assert.equal(await page.locator('.pw-report-toolbar .pw-rep-scope').count(), 3, 'scope tabs live in the toolbar')
    assert.equal(await page.locator('.pw-report-toolbar .pw-rep-tab').count(), 3, 'period tabs live in the toolbar')
    assert.ok((await page.locator('.pw-report-toolbar').boundingBox()).height < 76, 'toolbar is a single row')
    assert.equal(await page.getByText('完成项目功能', { exact: true }).count(), 1)
    await page.setViewportSize({ width: 440, height: 900 })
    await page.getByRole('button', { name: '整篇批注', exact: true }).click()
    const editor = await page.getByLabel('整篇批注内容').boundingBox()
    assert.ok(editor.y >= 0 && editor.y + editor.height <= 900, 'narrow editor stays in view')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await page.getByRole('heading', { name: '学习日报', exact: true }).waitFor()
    await page.getByRole('heading', { name: '学习项目', exact: true }).waitFor()
  })
  await check('project directories use the shared path list with add and remove actions', async () => {
    await page.setViewportSize({ width: 1200, height: 980 })
    await mount('daily-report')
    const section = name => page.locator('.pw-panel-section').filter({ has: page.getByRole('heading', { name, exact: true }) })
    const work = section('工作项目')
    const study = section('学习项目')
    const input = work.getByRole('textbox', { name: '填写项目目录路径' })
    const add = work.getByRole('button', { name: '添加', exact: true })
    const paths = ['/Users/me/Developer/shenshui', '/Volumes/Work/other-project', '/Users/me/Developer/notes']
    await work.getByText('当前沿用已有项目配置，添加路径后会自动归类', { exact: true }).waitFor()
    await input.fill(paths[0])
    const before = reportConfigPosts.length
    await input.blur()
    assert.equal(reportConfigPosts.length, before)
    failReportConfig = true
    await add.click()
    await work.getByRole('alert').filter({ hasText: '模拟项目保存失败，请重试' }).waitFor()
    assert.equal(await input.inputValue(), paths[0])
    failReportConfig = false
    await add.click()
    await work.getByText(paths[0], { exact: true }).waitFor()
    await input.fill(paths[0])
    const beforeDuplicate = reportConfigPosts.length
    await add.click()
    await work.getByText('这个目录已添加。', { exact: true }).waitFor()
    assert.equal(reportConfigPosts.length, beforeDuplicate)
    for (const path of paths.slice(1)) {
      await input.fill(path)
      const remove = work.getByRole('button', { name: '移除 ' + paths[0], exact: true })
      const pending = holdAPI('/report/config')
      const refresh = holdAPI('/report/status')
      const before = await input.boundingBox()
      await input.press('Enter')
      await pending.entered
      assert.equal(await remove.isDisabled(), true)
      assert.equal(await remove.evaluate(node => getComputedStyle(node).opacity), '1')
      assert.equal(await add.evaluate(node => getComputedStyle(node).opacity), '1')
      assert.equal((await input.boundingBox()).y, before.y)
      assert.equal(await input.inputValue(), path)
      pending.release()
      await refresh.entered
      assert.equal(await work.getByText(path, { exact: true }).count(), 0)
      assert.equal(await input.inputValue(), path)
      await page.evaluate(({ path }) => {
        const section = document.querySelector('.pw-rep-project-paths')
        const input = section.querySelector('input')
        window.__partialPathUpdate = false
        const observer = new MutationObserver(() => {
          if ([...section.querySelectorAll('.pw-path-field > span')].some(node => node.textContent === path) && input.value) {
            window.__partialPathUpdate = true
          }
        })
        observer.observe(section, { subtree: true, childList: true, characterData: true, attributes: true })
        window.__stopPathObserver = () => observer.disconnect()
      }, { path })
      refresh.release()
      await work.getByText(path, { exact: true }).waitFor()
      assert.equal(await input.inputValue(), '')
      assert.equal(await page.evaluate(() => { window.__stopPathObserver(); return window.__partialPathUpdate }), false)
    }
    assert.deepEqual(reportConfigPosts.at(-1).projectRoots, { work: paths })
    assert.equal(Object.hasOwn(reportConfigPosts.at(-1), 'projects'), false)
    await work.getByRole('button', { name: '移除 ' + paths[2], exact: true }).focus()
    const removal = holdAPI('/report/config')
    await work.getByRole('button', { name: '移除 ' + paths[2], exact: true }).click()
    await removal.entered
    assert.equal(await work.getByText(paths[2], { exact: true }).count(), 1)
    assert.equal(await work.getByRole('button', { name: '移除 ' + paths[0], exact: true }).evaluate(node => getComputedStyle(node).opacity), '1')
    removal.release()
    await work.getByText(paths[2], { exact: true }).waitFor({ state: 'detached' })
    assert.deepEqual(reportConfigPosts.at(-1).projectRoots, { work: paths.slice(0, 2) })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '填写项目目录路径')
    for (const width of [1200, 760, 420]) {
      await page.setViewportSize({ width, height: 980 })
      await work.screenshot({ path: join(output, 'report-project-paths-' + width + '.png') })
      assert.equal(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true)
    }
    await page.getByText('来源与存储设置', { exact: true }).click()
    const source = section('会话来源')
    const syncPath = 'D:\\SessionArchive'
    await source.getByText(syncPath, { exact: true }).waitFor()
    assert.equal(await source.locator('.pw-path-row').filter({ hasText: 'WorkBuddy' }).getByText('未启用', { exact: true }).count(), 1)
    assert.equal(await section('同步会话来源').count(), 0)
    await input.fill(syncPath)
    await add.click()
    await work.getByText(syncPath, { exact: true }).waitFor()
    assert.deepEqual(reportConfigPosts.at(-1).projectRoots, { work: [...paths.slice(0, 2), syncPath] })
    await input.fill('/unsaved')
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await study.getByRole('heading', { name: '学习项目', exact: true }).waitFor()
    assert.equal(await study.getByRole('textbox', { name: '填写项目目录路径' }).inputValue(), '')
    assert.equal(await study.getByText(syncPath, { exact: true }).count(), 0)
    assert.equal(await source.getByText(syncPath, { exact: true }).count(), 1)
  })
  await check('project space keeps one weekly document per project and uses mapped names', async () => {
    reportProjectPaths = []
    reportProjectSchedules.clear()
    reportGenerateAllPosts.length = 0
    await page.setViewportSize({ width: 1200, height: 980 })
    await mount('session-sync')
    await mount('daily-report')
    await page.waitForFunction(() => {
      const button = document.querySelector('header button')
      return button && !button.disabled
    })
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await page.getByRole('textbox', { name: '填写项目目录路径' }).waitFor()
    assert.equal(await page.getByText('尚未添加路径', { exact: true }).count(), 0, 'empty project list has no placeholder line')
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(output, 'report-project-empty-1200.png') })
    const periodGroup = page.getByRole('group', { name: '报告周期', exact: true })
    assert.equal(await periodGroup.count(), 1, 'project space shows only the weekly period')
    assert.equal(await periodGroup.innerText(), '周报')
    assert.equal(await periodGroup.getByText('日报', { exact: true }).count(), 0)
    assert.equal(await periodGroup.getByText('月报', { exact: true }).count(), 0)
    const scopeBox = await page.locator('.pw-rep-scope[data-on="1"]').boundingBox()
    const periodBox = await page.locator('.pw-rep-period-static').boundingBox()
    assert.ok(Math.abs(scopeBox.y + scopeBox.height / 2 - (periodBox.y + periodBox.height / 2)) <= 1, 'weekly tag stays on the toolbar baseline')
    assert.equal(await page.getByRole('group', { name: '项目', exact: true }).count(), 0, 'no empty project picker group')

    const section = page.locator('.pw-panel-section').filter({ has: page.getByRole('heading', { name: '项目', exact: true }) })
    const pathInput = section.getByRole('textbox', { name: '填写项目目录路径' })
    const nameInput = section.getByRole('textbox', { name: '项目名称' })
    assert.ok((await nameInput.boundingBox()).width >= 240, 'project name field leaves enough room for a Chinese name')
    await pathInput.fill('D:\\WorkingSet\\项目甲')
    await nameInput.fill('漏损智能体')
    await section.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('heading', { name: '项目周报 · 漏损智能体', exact: true }).waitFor()
    await page.waitForFunction(() => {
      const button = document.querySelector('header button')
      return button && !button.disabled
    })
    await page.waitForTimeout(250)
    assert.equal(await page.locator('header button').innerText(), '立即生成')
    assert.equal(await section.getByText('未生成', { exact: true }).count(), 1)
    assert.equal(await section.getByText('D:\\WorkingSet\\项目甲', { exact: true }).count(), 1)
    assert.equal(await page.locator('.pw-rep-project-tab').filter({ hasText: '漏损智能体' }).count(), 1)
    const primaryBackground = await page.locator('header button').evaluate(node => getComputedStyle(node).backgroundColor)
    const activeBackground = await page.locator('.pw-rep-project-tab[data-on="1"]').evaluate(node => getComputedStyle(node).backgroundColor)
    assert.equal(activeBackground, primaryBackground, 'current project uses the primary action color')
    assert.equal(await page.locator('.pw-rep-project-tab').filter({ hasText: '当前' }).count(), 0)
    assert.equal(await section.locator('[data-current="1"]').getByText('漏损智能体', { exact: true }).count(), 1)
    assert.equal(await page.locator('.pw-report-file').count(), 0)

    await pathInput.fill('D:\\WorkingSet\\项目乙')
    await nameInput.fill('报告工具')
    await section.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('heading', { name: '项目周报 · 报告工具', exact: true }).waitFor()
    await page.waitForTimeout(250)
    assert.equal(await page.locator('.pw-rep-project-tab').count(), 2)
    assert.equal(await page.locator('.pw-rep-project-tab[data-on="1"]').count(), 1)
    assert.equal(await page.locator('.pw-rep-project-tab[data-on="1"]').evaluate(node => getComputedStyle(node).backgroundColor), primaryBackground)
    assert.equal(await section.getByText('未生成', { exact: true }).count(), 2)
    assert.equal(await page.locator('.pw-rep-project-tab').filter({ hasText: '当前' }).count(), 0)
    assert.equal(await section.locator('[data-current="1"]').getByText('报告工具', { exact: true }).count(), 1)
    assert.deepEqual(reportConfigPosts.at(-1).projectReports.map(row => [row.name, row.path]), [
      ['漏损智能体', 'D:\\WorkingSet\\项目甲'],
      ['报告工具', 'D:\\WorkingSet\\项目乙'],
    ])

    await page.getByRole('button', { name: '生成本周全部', exact: true }).click()
    await page.getByText('已生成 2 份项目周报', { exact: true }).waitFor()
    assert.equal(await section.getByText('已生成', { exact: true }).count(), 2)
    assert.equal(reportGenerateAllPosts.length, 1)
    assert.equal(reportGenerateAllPosts[0].key, '2026-10-26')
    await page.getByText('报告工具：完成登录联调', { exact: true }).waitFor()
    assert.equal(await page.locator('.pw-report-file').innerText(), 'D:\\Reports\\projects\\报告工具\\weekly\\2026-10-26\\draft.md')

    await page.getByRole('button', { name: '漏损智能体', exact: true }).click()
    await page.getByRole('heading', { name: '项目周报 · 漏损智能体', exact: true }).waitFor()
    await page.getByText('漏损智能体：完成登录联调', { exact: true }).waitFor()
    assert.equal(await section.locator('[data-current="1"]').getByText('漏损智能体', { exact: true }).count(), 1)
    assert.equal(await page.locator('.pw-report-file').innerText(), 'D:\\Reports\\projects\\漏损智能体\\weekly\\2026-10-26\\draft.md')
    assert.equal(await section.getByText('已生成', { exact: true }).count(), 2)

    await page.getByRole('button', { name: '整篇批注', exact: true }).click()
    await page.getByLabel('整篇批注内容').fill('项目周报也要能批注')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByText('项目周报也要能批注', { exact: true }).waitFor()
    assert.equal(annotationPosts.at(-1).scope, 'project')
    assert.equal(annotationPosts.at(-1).project, 'D:\\WorkingSet\\项目甲')
    await page.getByRole('switch', { name: '定时任务', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true')
    assert.equal(reportConfigPosts.at(-1).schedule.scope, 'project')
    assert.equal(reportConfigPosts.at(-1).schedule.project, 'D:\\WorkingSet\\项目甲')
    await page.waitForFunction(() => {
      const button = document.querySelector('header button')
      return button && !button.disabled
    })
    await page.waitForTimeout(250)
    for (const width of [1200, 440]) {
      await page.setViewportSize({ width, height: 980 })
      await page.locator('.pw-rep').evaluate(node => { node.scrollTop = 0 })
      await page.waitForTimeout(80)
      await page.screenshot({ path: join(output, 'report-project-weekly-' + width + '.png') })
      assert.equal(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true)
    }
    await page.setViewportSize({ width: 1200, height: 980 })
    await section.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'report-project-list-1200.png') })
    await section.getByRole('button', { name: '移除 漏损智能体', exact: true }).click()
    await page.getByRole('heading', { name: '项目周报 · 报告工具', exact: true }).waitFor()
    await section.getByRole('button', { name: '移除 报告工具', exact: true }).click()
    await page.waitForFunction(() => document.querySelectorAll('.pw-rep-project-tab').length === 0)
    assert.equal(await page.getByText('尚未添加路径', { exact: true }).count(), 0, 'empty project list has no placeholder line')
    assert.deepEqual(reportConfigPosts.at(-1).projectReports, [])
    assert.equal(await page.locator('.pw-rep-project-tab').count(), 0)
    reportAnnotations = []
    annotationPosts.length = 0
    reportProjectSchedules.clear()
  })
  await check('empty annotations fit beside a short report without scrollbars', async () => {
    reportAnnotations = []
    revisionText = '# 工作日报\n本期没有可整理的项目记录。'
    await mount('session-sync')
    await mount('daily-report')
    for (const width of [1200, 420]) {
      await page.setViewportSize({ width, height: 900 })
      const rail = page.getByRole('region', { name: '批注', exact: true })
      await rail.getByText('还没有批注', { exact: true }).waitFor()
      assert.ok(await rail.evaluate(node => node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1), 'empty state fits without either scrollbar')
      assert.equal(await rail.getByRole('button', { name: '按批注修改报告', exact: true }).count(), 0)
      await rail.screenshot({ path: join(output, 'annotation-empty-' + width + '.png') })
    }
    revisionText = null
  })
  await check('annotation rail stays within report height and scrolls to the last card and actions', async () => {
    await page.setViewportSize({ width: 1200, height: 900 })
    const frame = await page.addStyleTag({ content: '#root{height:520px!important;overflow:hidden}' })
    reportAnnotations = Array.from({ length: 8 }, (_, index) => ({
      id: 'rail-' + index,
      kind: index === 0 ? 'overall' : 'inline',
      quote: index === 0 ? '' : '完成项目功能',
      note: '这一段的结论和建议不够具体，需要补充上线时间、验收口径和后续负责人，避免领导下一次追问。',
      createdAt: now - (index + 1) * 60_000,
      anchorState: 'current',
      heading: index === 0 ? '' : '今天做了什么',
    }))
    await mount('session-sync')
    await mount('daily-report')
    if (await page.getByRole('button', { name: '预览', exact: true }).count()) await page.getByRole('button', { name: '预览', exact: true }).click()
    await page.locator('.pw-rep-doc').waitFor()
    await page.locator('.pw-rep-note').first().waitFor()
    const rail = page.locator('.pw-rep-rail')
    assert.equal(await rail.locator('.pw-rep-note').count(), 8)
    assert.equal(await rail.evaluate(node => node.scrollHeight > node.clientHeight), true, 'overflowing rail scrolls internally')
    const previewHeight = await page.locator('.pw-rep-preview-wrap').evaluate(node => node.getBoundingClientRect().height)
    const railHeight = await rail.evaluate(node => node.getBoundingClientRect().height)
    assert.ok(railHeight <= previewHeight + 1, 'rail never exceeds report height')
    await rail.locator('.pw-rep-note').first().hover()
    const start = await rail.evaluate(node => node.scrollTop)
    const bottom = rail.getByRole('button', { name: /按 8 条批注修改报告/ })
    for (let step = 0; step < 12; step++) {
      await page.mouse.wheel(0, 230)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      if (await bottom.evaluate(node => {
        const box = node.getBoundingClientRect(), rail = node.closest('.pw-rep-rail').getBoundingClientRect()
        return box.top >= rail.top && box.bottom <= rail.bottom
      })) break
    }
    assert.ok(await rail.evaluate(node => node.scrollTop) > start, 'wheel over annotations scrolls the rail')
    const railBox = await rail.boundingBox()
    const bottomBox = await bottom.boundingBox()
    assert.ok(bottomBox.y >= railBox.y && bottomBox.y + bottomBox.height <= railBox.y + railBox.height + 1, 'the last card and revision button are reachable by rail scrolling')
    await page.screenshot({ path: join(output, 'report-rail-bottom.png') })
    await rail.getByRole('button', { name: '按 8 条批注修改报告', exact: true }).scrollIntoViewIfNeeded()
    await page.getByRole('button', { name: '整篇批注', exact: true }).click()
    await page.getByLabel('整篇批注内容').waitFor()
    const composer = await page.getByLabel('整篇批注内容').boundingBox()
    const composerRailBox = await rail.boundingBox()
    assert.ok(composer.y >= composerRailBox.y && composer.y + composer.height <= composerRailBox.y + composerRailBox.height + 1, 'composer stays inside the rail')
    const firstCard = await page.locator('.pw-rep-note').first().boundingBox()
    assert.ok(composer.y + composer.height <= firstCard.y, 'whole-report composer precedes every existing card')
    reportAnnotations = []
    await frame.evaluate(node => node.remove())
    await page.setViewportSize({ width: 1100, height: 980 })
  })
  await check('dragging report text in either direction opens a comment with the same selection', async () => {
    await mount('session-sync')
    await mount('daily-report')
    const line = page.locator('.pw-rep-doc').getByText('完成项目功能', { exact: true })
    await line.scrollIntoViewIfNeeded()
    for (const reverse of [false, true]) {
      const points = await line.evaluate(node => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const rect = range.getBoundingClientRect()
        return { left: rect.left + 1, right: rect.right - 1, y: rect.top + rect.height / 2 }
      })
      await page.mouse.move(reverse ? points.right : points.left, points.y)
      await page.mouse.down()
      await page.mouse.move(reverse ? points.left : points.right, points.y, { steps: 8 })
      await page.mouse.up()
      await page.getByRole('button', { name: '批注', exact: true }).click()
      const composer = page.getByRole('textbox', { name: '批注内容', exact: true }).locator('..')
      await composer.getByText('完成项目功能', { exact: true }).waitFor()
      assert.equal(await composer.evaluate(node => {
        const cards = node.parentElement.querySelectorAll('.pw-rep-note')
        return [...cards].every(card => Boolean(card.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
      }), true, 'inline composer follows existing cards')
      await composer.getByRole('button', { name: '取消', exact: true }).click()
      await line.scrollIntoViewIfNeeded()
    }
  })
  await check('a quote that spans a heading and its list scrolls to the first block', async () => {
    await page.setViewportSize({ width: 1200, height: 900 })
    reportAnnotations = [{
      id: 'span-quote', kind: 'inline', quote: '今天做了什么\n- 完成项目功能',
      note: '这一段整体再展开一点。', createdAt: now, anchorState: 'current', heading: '今天做了什么',
    }]
    await mount('session-sync')
    await mount('daily-report')
    if (await page.getByRole('button', { name: '预览', exact: true }).count()) await page.getByRole('button', { name: '预览', exact: true }).click()
    await page.locator('.pw-rep-note').first().waitFor()
    await page.locator('.pw-rep-note').first().locator('button').first().click()
    await page.waitForTimeout(120)
    assert.equal(await page.getByText('原句已不在当前稿').count(), 0, 'spanning quote is not reported missing')
    const highlight = await page.locator('.pw-rep-doc [data-md="h2"]').filter({ hasText: '今天做了什么' }).evaluate(node => node.style.background)
    assert.notEqual(highlight, '', 'the heading at the start of the quote is highlighted')
    reportAnnotations = []
  })
  await check('all panels fit narrow windows', async () => {
    await page.setViewportSize({ width: 440, height: 900 })
    for (const key of ['daily-report', 'session-sync']) {
      await mount(key)
      await page.getByRole('heading', { name: '定时任务', exact: true }).waitFor()
      assert.equal(await page.locator('.pw-panel-shell').evaluate(node => getComputedStyle(node).paddingLeft), '16px')
      assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), key + ' horizontal overflow')
      if (key === 'session-sync') {
        await configAction(() => page.getByLabel('本机角色', { exact: true }).selectOption('uploader'))
        const narrowFields = await page.locator('.pw-sync-form .pw-sync-field').evaluateAll(nodes => nodes.map(node => {
          const label = node.children[0].getBoundingClientRect()
          const control = node.children[1].getBoundingClientRect()
          return { stacked: control.top >= label.bottom - 1, leading: Math.abs(control.left - label.left), gap: control.top - label.bottom }
        }))
        narrowFields.forEach((row, index) => {
          assert.equal(row.stacked, true, 'narrow windows stack label ' + index + ' above its control')
          assert.ok(row.leading <= 1, 'stacked control ' + index + ' starts at the label edge')
          assert.ok(row.gap >= 4, 'stacked label ' + index + ' keeps a readable gap: ' + row.gap)
        })
        assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'narrow settings overflow')
        await page.locator('.pw-sync-settings').screenshot({ path: join(output, 'session-settings-narrow.png') })
        await configAction(() => page.getByLabel('本机角色', { exact: true }).selectOption('collector'))
      }
      await page.screenshot({ path: join(output, key + '-narrow.png'), fullPage: true })
    }
  })
  await check('typing and syncing never save unadded paths; explicit path changes preserve errors and input', async () => {
    await page.evaluate(() => {
      const interval = window.setInterval
      window.__panelNativeInterval = interval
      window.setInterval = (fn, ms) => interval(fn, ms === 20_000 ? 100 : ms)
    })
    await mount('session-sync')
    const removeRepository = () => page.locator('.pw-sync-settings').getByRole('button', { name: '移除 ' + sync.config.repository, exact: true }).click({ force: true })
    const addRepository = () => page.locator('.pw-sync-repository').getByRole('button', { name: '添加', exact: true }).click()
    await page.locator('.pw-sync-settings').getByText(sync.config.repository, { exact: true }).waitFor()
    await configAction(removeRepository)
    assert.equal(sync.config.repository, '')
    assert.equal(sync.config.enabled, false)
    await page.getByPlaceholder('填写会话仓库目录').waitFor({ state: 'visible' })
    assert.equal(await page.getByRole('button', { name: '立即拉取', exact: true }).isDisabled(), true)
    const savedCount = () => posts.filter(item => item.path === '/session-sync/config').length
    const beforeTyping = savedCount()
    await page.getByPlaceholder('填写会话仓库目录').fill('E:\\NewArchive')
    await page.getByPlaceholder('填写会话仓库目录').blur()
    await page.waitForResponse(response => response.url().endsWith('/session-sync/status'))
    assert.equal(await page.getByPlaceholder('填写会话仓库目录').inputValue(), 'E:\\NewArchive')
    assert.equal(savedCount(), beforeTyping)
    assert.equal(sync.config.repository, '')
    await configAction(addRepository)
    assert.equal(sync.config.repository, 'E:\\NewArchive')
    await configAction(() => page.getByLabel('本机角色', { exact: true }).selectOption('uploader'))
    await page.getByPlaceholder('填写会话目录').fill('E:\\NotAdded')
    await page.getByPlaceholder('填写会话目录').blur()
    const completed = page.waitForResponse(response => response.url().endsWith('/session-sync/run'))
    await page.getByRole('button', { name: '立即上传', exact: true }).click()
    await completed
    assert.equal(runConfigs.at(-1).repository, 'E:\\NewArchive')
    assert.equal(runConfigs.at(-1).sources.some(source => source.path === 'E:\\NotAdded'), false)
    await page.getByRole('button', { name: '立即上传', exact: true }).waitFor()
    await configAction(removeRepository)
    await page.getByPlaceholder('填写会话仓库目录').fill('bad-path')
    await configAction(addRepository)
    await page.getByRole('status').filter({ hasText: '会话仓库必须是绝对地址' }).waitFor()
    assert.equal(sync.config.repository, '')
    assert.equal(await page.getByPlaceholder('填写会话仓库目录').inputValue(), 'bad-path')
    await page.getByPlaceholder('填写会话仓库目录').fill('E:\\FixedArchive')
    await configAction(addRepository)
    assert.equal(sync.config.repository, 'E:\\FixedArchive')
  })
  await page.evaluate(() => { window.setInterval = window.__panelNativeInterval })
  const ready = () => page.waitForFunction(() => {
    const button = document.querySelector('header button')
    return button && !button.disabled
  })
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await check('running tasks keep hidden remove buttons hidden, even while hovering disabled rows', async () => {
    await page.setViewportSize({ width: 1100, height: 980 })
    for (const [key, path] of [['daily-report', '/report/generate'], ['session-sync', '/session-sync/run']]) {
      await mount(key)
      await ready()
      const summary = page.locator('summary')
      if (await summary.count()) await summary.click()
      await page.mouse.move(0, 0)
      const primary = page.locator('header button')
      const before = await primary.boundingBox()
      const hold = holdAPI(path)
      await primary.click()
      await hold.entered
      await page.waitForFunction(() => document.querySelector('header button').disabled)
      assert.equal(await page.getByText(/正在同步会话|正在汇总记录并生成报告/).count(), 0)
      const removal = page.locator('.pw-path-remove')
      assert.ok(await removal.count() > 0)
      assert.deepEqual(await removal.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity)), Array(await removal.count()).fill('0'), key + ' disabled opacity')
      await page.screenshot({ path: join(output, key + '-running.png'), fullPage: true })
      await removal.first().locator('..').hover()
      assert.equal(await removal.first().evaluate(node => getComputedStyle(node).opacity), '0', key + ' disabled hover')
      assert.equal((await primary.boundingBox()).width, before.width, key + ' action width')
      hold.release()
      await ready()
      await removal.first().focus()
      assert.equal(await removal.first().evaluate(node => getComputedStyle(node).opacity), '1', key + ' keyboard access')
      await primary.focus()
      await page.mouse.move(0, 0)
      const expectedOpacity = key === 'daily-report' ? '1' : '0'
      assert.equal(await removal.first().evaluate(node => getComputedStyle(node).opacity), expectedOpacity, key + ' resting remove button')
    }
  })
  await check('slow report switches retain the current content until the new selection is ready', async () => {
    await mount('daily-report')
    await ready()
    if (await page.getByRole('button', { name: '预览', exact: true }).count()) await page.getByRole('button', { name: '预览', exact: true }).click()
    await page.locator('.pw-rep-doc').waitFor()
    await page.getByRole('button', { name: '整篇批注' }).click()
    await page.getByRole('textbox', { name: '整篇批注内容' }).fill('切换期间不要误存到下一份日报')
    const before = await page.locator('.pw-record').boundingBox()
    studyAnnotations = [{ id: 'first-study-note', kind: 'overall', note: '学习日报的批注随正文一起加载', createdAt: new Date(now).toISOString() }]
    const hold = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('scope') === 'study')
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await hold.entered
    await paint()
    assert.equal(await page.getByRole('heading', { name: '工作日报', exact: true }).count(), 1)
    assert.equal((await page.locator('.pw-record').boundingBox()).y, before.y, 'pending scope switch keeps the report in place')
    assert.equal((await page.locator('.pw-record').boundingBox()).height, before.height, 'no temporary empty card')
    assert.equal(await page.getByText('完成项目功能', { exact: true }).count(), 1, 'preview stays until the next report arrives')
    const remove = page.locator('.pw-rep-project-paths .pw-path-remove').first()
    assert.equal(await remove.isDisabled(), true)
    assert.equal(await remove.evaluate(node => getComputedStyle(node).opacity), '1')
    assert.equal(await page.locator('.pw-rep-note-save').isDisabled(), true)
    const beforePosts = annotationPosts.length
    await page.getByRole('textbox', { name: '整篇批注内容' }).press('Enter')
    assert.equal(annotationPosts.length, beforePosts)
    hold.release()
    await page.getByRole('heading', { name: '学习日报', exact: true }).waitFor()
    assert.equal(await page.getByText(studyAnnotations[0].note, { exact: true }).count(), 1, 'annotations arrive with the first render')
    assert.equal(await page.getByText('还没有批注', { exact: true }).count(), 0)
    studyAnnotations = null
    await ready()
    assert.equal(await page.getByRole('button', { name: '收起', exact: true }).count(), 1)
    assert.equal(await page.getByRole('textbox', { name: '整篇批注内容' }).count(), 0)
    assert.equal(await page.getByText('完成项目功能', { exact: true }).count(), 1, 'the document stays open across periods')
    const period = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('period') === 'weekly')
    await page.getByRole('button', { name: '周报', exact: true }).click()
    await period.entered
    assert.equal(await page.getByRole('heading', { name: '学习日报', exact: true }).count(), 1)
    period.release()
    await page.getByRole('heading', { name: '学习周报', exact: true }).waitFor()
  })
  await check('report navigation keeps action tones stable while the next period loads', async () => {
    const previousAnnotations = reportAnnotations
    reportAnnotations = [...previousAnnotations, {
      id: 'tone-note',
      kind: 'overall',
      note: '切换期间保持批注操作色调',
      status: 'pending',
      createdAt: new Date(now).toISOString(),
    }]
    await mount('session-sync')
    await mount('daily-report')
    await ready()
    await page.getByText('切换期间保持批注操作色调', { exact: true }).waitFor()
    const primary = page.locator('header button').filter({ hasText: '立即生成' })
    const annotation = page.getByRole('button', { name: '整篇批注', exact: true })
    const schedule = page.getByRole('switch', { name: '定时任务', exact: true })
    const noteEdit = page.getByRole('button', { name: '编辑', exact: true })
    const noteRemove = page.getByRole('button', { name: '删除', exact: true })
    const actionNodes = [primary, annotation, schedule, noteEdit, noteRemove]
    const snapshot = () => Promise.all(actionNodes.map(node => node.evaluate(element => {
      const style = getComputedStyle(element)
      return { background: style.backgroundColor, color: element.getAttribute('role') === 'switch' ? null : style.color, opacity: style.opacity }
    })))
    const before = await snapshot()
    const hold = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('scope') === 'study')
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await hold.entered
    await paint()
    const during = await snapshot()
    assert.deepEqual(during, before, 'navigation loading must not flash action tones')
    hold.release()
    await page.getByRole('heading', { name: '学习日报', exact: true }).waitFor()
    await ready()
    await page.getByRole('button', { name: '工作', exact: true }).click()
    await page.getByRole('heading', { name: '工作日报', exact: true }).waitFor()
    reportAnnotations = previousAnnotations
  })
  await check('history navigation and return-to-current keep the toolbar and content in place', async () => {
    for (const width of [1100, 440]) {
      await page.setViewportSize({ width, height: 980 })
      await mount('session-sync')
      await mount('daily-report')
      await ready()
      const toolbar = await page.locator('.pw-report-toolbar').boundingBox()
      const record = await page.locator('.pw-record').boundingBox()
      const hold = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('key') === '2026-10-31')
      await page.getByRole('button', { name: '上一期', exact: true }).click()
      await hold.entered
      await paint()
      assert.equal((await page.locator('.pw-record').boundingBox()).y, record.y, 'pending date switch keeps the report in place')
      assert.equal(await page.locator('.pw-report-file').innerText(), 'D:\\Reports\\work\\daily\\2026-11-01\\draft.md')
      hold.release()
      await page.getByText('D:\\Reports\\work\\daily\\2026-10-31\\draft.md', { exact: true }).waitFor()
      await ready()
      assert.equal((await page.locator('.pw-report-toolbar').boundingBox()).height, toolbar.height)
      assert.equal((await page.locator('.pw-record').boundingBox()).y, record.y)
      await page.getByRole('button', { name: '回到当前', exact: true }).click()
      await page.getByText('D:\\Reports\\work\\daily\\2026-11-01\\draft.md', { exact: true }).waitFor()
      assert.equal((await page.locator('.pw-record').boundingBox()).y, record.y)
    }
  })
  await check('late navigation responses and failed switches never overwrite the current selection', async () => {
    const daily = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('scope') === 'study' && new URL(request.url()).searchParams.get('period') === 'daily')
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await daily.entered
    const weekly = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('period') === 'weekly')
    await page.getByRole('button', { name: '周报', exact: true }).click()
    await weekly.entered
    weekly.release()
    await page.getByRole('heading', { name: '学习周报', exact: true }).waitFor()
    const stale = page.waitForResponse(response => response.url().includes('scope=study&period=daily'))
    daily.release()
    await stale
    await paint()
    assert.equal(await page.getByRole('heading', { name: '学习周报', exact: true }).count(), 1)
    const failed = holdAPI('/report/status', request => new URL(request.url()).searchParams.get('scope') === 'work', { json: { ok: false, error: 'mock-unavailable' } })
    await page.getByRole('button', { name: '工作', exact: true }).click()
    await failed.entered
    failed.release()
    await page.getByRole('alert').filter({ hasText: '读取失败：mock-unavailable' }).waitFor()
    await ready()
    assert.equal(await page.getByRole('heading', { name: '学习周报', exact: true }).count(), 1)
    await page.getByRole('button', { name: '工作', exact: true }).click()
    await page.getByRole('heading', { name: '工作周报', exact: true }).waitFor()
  })
  await check('regenerating preserves an open preview and never pulls a later selection back', async () => {
    await mount('session-sync')
    await mount('daily-report')
    await ready()
    if (await page.getByRole('button', { name: '预览', exact: true }).count()) await page.getByRole('button', { name: '预览', exact: true }).click()
    await page.locator('.pw-rep-doc').waitFor()
    const before = await page.locator('.pw-record').boundingBox()
    const generation = holdAPI('/report/generate')
    await page.getByRole('button', { name: '立即生成', exact: true }).click()
    await generation.entered
    generation.release()
    await ready()
    assert.equal(await page.getByRole('button', { name: '收起', exact: true }).count(), 1)
    assert.equal((await page.locator('.pw-record').boundingBox()).height, before.height)
    const late = holdAPI('/report/generate')
    await page.getByRole('button', { name: '立即生成', exact: true }).click()
    await late.entered
    await page.getByRole('button', { name: '学习', exact: true }).click()
    await page.getByRole('heading', { name: '学习日报', exact: true }).waitFor()
    late.release()
    await ready()
    assert.equal(await page.getByRole('heading', { name: '学习日报', exact: true }).count(), 1)
    const failure = holdAPI('/report/generate', () => true, { json: { ok: false, error: 'mock-generation-failed' } })
    await page.getByRole('button', { name: '立即生成', exact: true }).click()
    await failure.entered
    failure.release()
    await page.getByRole('alert').filter({ hasText: '生成失败：mock-generation-failed' }).waitFor()
    assert.equal(await page.locator('.pw-rep-alert').evaluate(node => node.closest('.pw-panel') !== null), true, 'error stays inside the panel')
    await ready()
    assert.equal(await page.getByRole('button', { name: '收起', exact: true }).count(), 1)
  })
  await check('schedule changes and scrollbars do not move the surrounding layout in wide or narrow windows', async () => {
    for (const width of [1100, 440]) {
      await page.setViewportSize({ width, height: 900 })
      for (const key of ['daily-report', 'session-sync']) {
        await mount(key)
        await ready()
        await page.locator('.pw-panel').evaluate(node => { node.scrollTop = 0 })
        const section = page.locator('section').filter({ has: page.getByRole('heading', { name: '定时任务', exact: true }) })
        const toggle = section.getByRole('switch')
        await toggle.scrollIntoViewIfNeeded()
        const before = await section.boundingBox()
        const record = await page.locator('.pw-record').boundingBox()
        const scrollAtToggle = await page.locator('.pw-panel').evaluate(node => node.scrollTop)
        const enabled = await toggle.getAttribute('aria-checked')
        await toggle.click()
        await page.waitForFunction(enabled => document.querySelector('[role="switch"]').getAttribute('aria-checked') !== enabled, enabled)
        await ready()
        assert.equal(await page.getByText(/已[开启关闭更新]{2}(定时生成|定时表达式)/).count(), 0)
        assert.equal((await section.boundingBox()).height, before.height, key + ' schedule height at ' + width)
        assert.equal((await page.locator('.pw-record').boundingBox()).y, record.y, key + ' record position at ' + width)
        assert.equal(await page.locator('.pw-panel').evaluate(node => node.scrollTop), scrollAtToggle, key + ' toggle scroll position')
        const x = (await page.locator('h1').boundingBox()).x
        const summary = page.locator('summary')
        if (await summary.count()) {
          await summary.scrollIntoViewIfNeeded()
          const scrollAtSummary = await page.locator('.pw-panel').evaluate(node => node.scrollTop)
          await summary.click()
          assert.equal((await page.locator('h1').boundingBox()).x, x, key + ' scrollbar appearance')
          await summary.click()
          assert.equal((await page.locator('h1').boundingBox()).x, x, key + ' scrollbar disappearance')
          assert.equal(await page.locator('.pw-panel').evaluate(node => node.scrollTop), scrollAtSummary, key + ' summary scroll position')
        }
        assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), key + ' horizontal overflow')
      }
    }
  })
  await check('late polling responses cannot restore outdated session counts', async () => {
    await page.evaluate(() => {
      const nativeInterval = window.setInterval
      window.__panelPolls = {}
      window.__panelNativeInterval = nativeInterval
      window.setInterval = (callback, ms) => {
        window.__panelPolls[ms] = callback
        return nativeInterval(callback, ms)
      }
    })
    for (const [key, path] of [['session-sync', '/session-sync/status']]) {
      const initial = page.waitForResponse(response => new URL(response.url()).pathname === path)
      await mount(key)
      const old = structuredClone(await (await initial).json())
      await ready()
      old.pendingMessages = 999
      const delayed = holdAPI(path, () => true, { json: old })
      await page.evaluate(() => { window.__panelPolls[20_000]() })
      await delayed.entered
      await page.evaluate(() => window.__panelPolls[20_000]())
      const stale = page.waitForResponse(response => new URL(response.url()).pathname === path)
      delayed.release()
      await stale
      await paint()
      assert.equal((await page.locator('.pw-record').innerText()).includes('999'), false, key + ' stale status')
    }
    await page.evaluate(() => { window.setInterval = window.__panelNativeInterval })
  })
  await check('task results precede schedule configuration', async () => {
    for (const key of ['session-sync']) {
      await mount(key)
      await ready()
      const result = await page.locator('.pw-record').boundingBox()
      const timer = await page.getByRole('heading', { name: '定时任务', exact: true }).boundingBox()
      assert.ok(result.y < timer.y, key + ' result before timer')
    }
  })
  await check('evolution saves problem cards with screenshots, edits them and removes them without workflow states', async () => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await mount('evolution')
    await page.getByRole('tab', { name: '项目问题', exact: true }).waitFor()
    await page.getByRole('heading', { name: evolutionItems[0].title }).waitFor()
    const primary = page.locator('#pw-evo-primary')
    assert.equal(await primary.textContent(), '记录问题')
    assert.equal(await page.getByRole('button', { name: '标记完成', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '记录成功', exact: true }).count(), 0)
    const projectStorage = page.locator('#pw-evo-panel-project .pw-panel-section').filter({ has: page.getByRole('heading', { name: '保存位置', exact: true }) })
    assert.equal(await projectStorage.count(), 1, 'project issues expose exactly one storage section')
    assert.equal(await projectStorage.getByRole('button', { name: '修改', exact: true }).count(), 0, 'storage uses path actions instead of edit')
    assert.equal(await projectStorage.getByRole('button', { name: '移除 ' + issueRoot, exact: true }).evaluate(node => getComputedStyle(node).height), '30px')
    const projectRootInput = projectStorage.getByLabel('填写问题卡片保存位置', { exact: true })
    assert.equal(await projectRootInput.inputValue(), '')
    await projectRootInput.fill('relative\\issues')
    await projectStorage.getByRole('button', { name: '添加', exact: true }).click()
    await projectStorage.getByRole('alert').filter({ hasText: '请填写保存位置的绝对路径' }).waitFor()
    assert.equal(await projectRootInput.inputValue(), 'relative\\issues')
    await projectRootInput.fill('D:\\AgentData\\project-issues')
    await projectStorage.getByRole('button', { name: '添加', exact: true }).click()
    await projectStorage.getByText('D:\\AgentData\\project-issues', { exact: true }).waitFor()
    assert.equal(await projectRootInput.inputValue(), '')
    assert.equal(issueRoot, 'D:\\AgentData\\project-issues')
    assert.equal(issueConfigPosts.at(-1).issueRoot, 'D:\\AgentData\\project-issues')
    await page.evaluate(() => {
      const body = document.body
      body.dataset.dsDarkTheme = ''
      body.style.setProperty('--dsw-alias-bg-base', '#1f1f1f')
      body.style.setProperty('--dsw-alias-bg-layer-1', '#1a1a1a')
      body.style.setProperty('--dsw-alias-bg-layer-2', '#2c2c2e')
      body.style.setProperty('--dsw-alias-border-l1', '#3a3a3a')
      body.style.setProperty('--dsw-alias-border-l2', '#4a4a4a')
      body.style.setProperty('--dsw-alias-label-primary', '#f2f2f2')
      body.style.setProperty('--dsw-alias-label-secondary', '#cfd3d6')
      body.style.setProperty('--dsw-alias-label-tertiary', '#8a8a8a')
      body.style.setProperty('--dsw-alias-brand-primary', '#f9fafb')
    })
    await page.waitForTimeout(220)
    const disabledAppearance = locator => locator.evaluate(node => {
      const style = getComputedStyle(node)
      return { background: style.backgroundColor, color: style.color, opacity: style.opacity }
    })
    const enabledPrimary = await disabledAppearance(primary)
    assert.equal(enabledPrimary.opacity, '1')
    assert.equal(enabledPrimary.background, 'rgb(249, 250, 251)')
    assert.equal(enabledPrimary.color, 'rgb(31, 31, 31)')
    await page.screenshot({ path: join(output, 'evolution-dark-enabled-1440.png'), fullPage: true })
    await primary.click()
    assert.equal(await primary.isDisabled(), true)
    await page.waitForTimeout(220)
    const headerDisabled = await disabledAppearance(primary)
    const saveDisabled = await disabledAppearance(page.getByRole('button', { name: '保存卡片', exact: true }))
    for (const appearance of [headerDisabled, saveDisabled]) {
      assert.equal(appearance.opacity, '1')
      assert.equal(appearance.background, 'rgb(44, 44, 46)')
      assert.equal(appearance.color, 'rgb(207, 211, 214)')
    }
    await page.screenshot({ path: join(output, 'evolution-dark-disabled-1440.png'), fullPage: true })
    await page.evaluate(() => {
      const body = document.body
      delete body.dataset.dsDarkTheme
      body.style.removeProperty('--dsw-alias-bg-base')
      body.style.removeProperty('--dsw-alias-bg-layer-1')
      body.style.removeProperty('--dsw-alias-bg-layer-2')
      body.style.removeProperty('--dsw-alias-border-l1')
      body.style.removeProperty('--dsw-alias-border-l2')
      body.style.removeProperty('--dsw-alias-label-primary')
      body.style.removeProperty('--dsw-alias-label-secondary')
      body.style.removeProperty('--dsw-alias-label-tertiary')
      body.style.removeProperty('--dsw-alias-brand-primary')
    })
    assert.deepEqual(
      (await page.locator('form[aria-label="记录问题卡片"] button').allTextContents()).slice(-2),
      ['取消', '保存卡片'],
      'problem editor uses the shared cancel-then-submit order',
    )
    await page.getByLabel('问题标题', { exact: true }).fill('批注栏需要适应短报告')
    await page.getByLabel('项目或板块', { exact: true }).fill('报告')
    const issueDescription = page.getByLabel('问题描述', { exact: true })
    await issueDescription.fill('没有批注时不显示滚动条')
    assert.equal(await issueDescription.evaluate(node => getComputedStyle(node).outlineStyle), 'none')
    assert.notEqual(await issueDescription.evaluate(node => getComputedStyle(node).boxShadow), 'none')
    assert.equal(await page.getByRole('button', { name: '添加截图', exact: true }).count(), 0)
    assert.equal(await page.locator('input[type=file]').count(), 0)
    assert.equal(await page.getByText('可直接粘贴截图', { exact: true }).count(), 1)
    const issueForm = page.locator('form[aria-label="记录问题卡片"]')
    const pasteScreenshot = name => issueForm.evaluate((form, input) => {
      const bytes = Uint8Array.from(atob(input.png), char => char.charCodeAt(0))
      const file = () => new File([bytes], input.name, { type: 'image/png' })
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: file }],
          files: [file()],
        },
      })
      form.dispatchEvent(event)
    }, { png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==', name })
    await pasteScreenshot('问题截图.png')
    await page.waitForFunction(() => document.querySelectorAll('.pw-evo-shot-zone img').length === 1)
    await issueForm.evaluate((form, png) => {
      const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0))
      const transfer = new DataTransfer()
      transfer.items.add(new File([bytes], '拖入截图.png', { type: 'image/png' }))
      form.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    }, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==')
    await page.waitForTimeout(80)
    assert.equal(await page.locator('.pw-evo-shot-zone img').count(), 1, 'file drops are ignored')
    await pasteScreenshot('补回截图.png')
    await page.waitForFunction(() => document.querySelectorAll('.pw-evo-shot-zone img').length === 2)
    const imageRemovers = page.locator('form[aria-label="记录问题卡片"] .pw-evo-image-remove')
    assert.equal(await imageRemovers.count(), 2)
    const firstTile = imageRemovers.first().locator('..')
    const tile = await firstTile.boundingBox()
    const close = await imageRemovers.first().boundingBox()
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).width), '26px')
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).borderRadius), '50%')
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).opacity), '0')
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).pointerEvents), 'none')
    assert.ok(close.x > tile.x + tile.width / 2, 'screenshot close button stays at the top-right')
    assert.ok(close.y < tile.y + tile.height / 2, 'screenshot close button stays at the top-right')
    await firstTile.hover()
    await page.waitForTimeout(180)
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).opacity), '1')
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).pointerEvents), 'auto')
    assert.notEqual(
      await imageRemovers.first().evaluate(node => getComputedStyle(node).backgroundColor),
      'rgba(17, 24, 39, 0.88)',
      'screenshot close button uses panel colors instead of a standalone dark style',
    )
    await page.mouse.move(0, 0)
    await page.waitForTimeout(180)
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).opacity), '0')
    await imageRemovers.first().focus()
    await page.waitForTimeout(180)
    assert.equal(await imageRemovers.first().evaluate(node => getComputedStyle(node).opacity), '1', 'keyboard focus reveals the remove action')
    await imageRemovers.last().locator('..').hover()
    await page.waitForTimeout(180)
    await imageRemovers.last().click()
    assert.equal(await imageRemovers.count(), 1)
    await pasteScreenshot('补回截图.png')
    await page.waitForFunction(() => document.querySelectorAll('.pw-evo-shot-zone img').length === 2)
    await page.screenshot({ path: join(output, 'evolution-paste-1440.png'), fullPage: true })
    failItemSave = true
    await page.getByRole('button', { name: '保存卡片', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'mock-save-failed' }).waitFor()
    assert.equal(await page.getByLabel('问题标题', { exact: true }).inputValue(), '批注栏需要适应短报告')
    assert.equal(await page.locator('.pw-evo-shot-zone img').count(), 2)
    failItemSave = false
    await page.getByRole('button', { name: '保存卡片', exact: true }).click()
    const item = page.locator('article').filter({ has: page.getByRole('heading', { name: '批注栏需要适应短报告' }) })
    await item.waitFor()
    await page.waitForFunction(() => document.activeElement?.id === 'pw-evo-primary')
    assert.equal(itemPosts.at(-1).area, '报告')
    assert.equal(itemPosts.at(-1).images.length, 2)
    assert.equal(await item.getByRole('img', { name: '问题截图.png' }).count(), 1)
    assert.equal(await item.locator('img').count(), 2)
    await item.getByRole('button', { name: '编辑', exact: true }).click()
    await page.getByLabel('问题标题', { exact: true }).fill('批注栏需要适应短报告（已调整）')
    await page.getByRole('button', { name: '保存卡片', exact: true }).click()
    await page.getByRole('heading', { name: '批注栏需要适应短报告（已调整）' }).waitFor()
    const edited = page.locator('article').filter({ has: page.getByRole('heading', { name: '批注栏需要适应短报告（已调整）' }) })
    assert.equal(await edited.getByRole('img', { name: '问题截图.png' }).count(), 1)
    assert.equal(await edited.locator('img').count(), 2)
    await page.getByRole('button', { name: '导出清单', exact: true }).click()
    await page.getByText(/问题清单：/).waitFor()
    await edited.getByRole('button', { name: '移除', exact: true }).click()
    assert.deepEqual(
      await edited.getByRole('button').allTextContents(),
      ['取消', '确认移除'],
      'destructive confirmation uses the shared cancel-then-confirm order',
    )
    await edited.getByRole('button', { name: '确认移除', exact: true }).click()
    await edited.waitFor({ state: 'detached' })
    assert.equal(await edited.count(), 0)
  })
  await check('evolution keeps instant and scheduled review separate with collapsed cards', async () => {
    evolution = []
    reviewResults = []
    reviewRoot = 'D:\\AgentData\\evolution\\reviews'
    await mount('evolution')
    await page.setViewportSize({ width: 1440, height: 900 })
    const projectPanel = await page.locator('#pw-evo-panel-project').elementHandle()
    const projectSections = await page.locator('#pw-evo-panel-project > .pw-panel-section').count()
    const projectHeight = (await page.locator('#pw-evo-panel-project').boundingBox()).height
    const projectTop = (await page.locator('#pw-evo-panel-project .pw-panel-section').first().boundingBox()).y
    const tabListTop = (await page.getByRole('tablist', { name: '改进类型', exact: true }).boundingBox()).y
    await page.getByRole('tab', { name: '项目问题', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.activeElement?.id === 'pw-evo-tab-review')
    assert.equal(await page.getByRole('tab', { name: '项目问题', exact: true }).getAttribute('tabindex'), '-1')
    assert.equal(await page.getByRole('tab', { name: 'AI 使用复盘', exact: true }).getAttribute('tabindex'), '0')
    assert.equal(await page.evaluate(node => node.isConnected, projectPanel), true)
    assert.equal(await page.locator('#pw-evo-panel-project').getAttribute('hidden'), '')
    await page.getByRole('button', { name: '开始复盘', exact: true }).waitFor()
    assert.equal(await page.locator('#pw-evo-primary').textContent(), '开始复盘')
    await page.getByRole('heading', { name: '定时任务', exact: true }).waitFor()
    await page.getByRole('switch', { name: '启用 AI 复盘定时任务', exact: true }).waitFor()
    const reviewStorage = page.locator('#pw-evo-panel-review .pw-panel-section').filter({ has: page.getByRole('heading', { name: '保存位置', exact: true }) })
    assert.equal(await reviewStorage.count(), 1, 'review exposes exactly one storage section')
    await reviewStorage.getByText(reviewRoot, { exact: true }).waitFor()
    const reviewSections = await page.locator('#pw-evo-panel-review > .pw-panel-section').count()
    const reviewHeight = (await page.locator('#pw-evo-panel-review').boundingBox()).height
    const reviewTabListTop = (await page.getByRole('tablist', { name: '改进类型', exact: true }).boundingBox()).y
    assert.equal(projectSections, 2, 'project tab uses the shared record and settings structure')
    assert.equal(reviewSections, 2, 'review tab uses the shared record and settings structure')
    assert.ok(Math.abs(projectHeight - reviewHeight) <= 1, `tab pages keep the same height (${projectHeight} vs ${reviewHeight})`)
    assert.ok(Math.abs(tabListTop - reviewTabListTop) <= 1, `tab navigation stays fixed while switching (${tabListTop} vs ${reviewTabListTop})`)
    assert.equal(await reviewStorage.getByRole('button', { name: '修改', exact: true }).count(), 0, 'review storage uses path actions instead of edit')
    assert.equal(await reviewStorage.getByRole('button', { name: '移除 ' + reviewRoot, exact: true }).evaluate(node => getComputedStyle(node).height), '30px')
    const rootInput = reviewStorage.getByLabel('填写复盘保存位置', { exact: true })
    assert.equal(await rootInput.inputValue(), '')
    await rootInput.fill('relative\\reviews')
    await reviewStorage.getByRole('button', { name: '添加', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '请填写复盘保存位置的绝对路径' }).waitFor()
    assert.equal(await rootInput.inputValue(), 'relative\\reviews')
    await rootInput.fill('D:\\AgentData\\review-cards')
    await reviewStorage.getByRole('button', { name: '添加', exact: true }).click()
    await reviewStorage.getByText('D:\\AgentData\\review-cards', { exact: true }).waitFor()
    assert.equal(await rootInput.inputValue(), '')
    assert.equal(await page.getByText('保存位置已更新', { exact: true }).count(), 0)
    assert.equal(reviewRoot, 'D:\\AgentData\\review-cards')
    assert.equal(reviewPosts.at(-1).reviewsRoot, 'D:\\AgentData\\review-cards')
    const reviewTop = (await page.locator('#pw-evo-panel-review .pw-panel-section').first().boundingBox()).y
    assert.ok(Math.abs(projectTop - reviewTop) <= 1, 'tab panels share the same content origin')
    assert.equal(await page.getByText('定时任务未启用', { exact: true }).count(), 0, 'timer state stays in the shared card')
    assert.equal(reviewPosts.filter(post => post.action === 'generate').length, 0, 'opening review never scans conversations')

    await page.getByLabel('复盘时间范围').selectOption('weekly')
    await page.getByRole('button', { name: '开始复盘', exact: true }).click()
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-review article').length === 1)
    assert.equal(await page.getByText('复盘完成，已生成一张新卡片', { exact: true }).count(), 0)
    assert.equal(reviewPosts.at(-1).period, 'weekly')
    await page.screenshot({ path: join(output, 'evolution-review-success-1440.png'), fullPage: true })
    const firstCard = page.locator('#pw-evo-panel-review article').first()
    const firstToggle = firstCard.locator('button[aria-expanded]')
    await firstCard.getByText('2026年11月7日 – 11月14日 周复盘', { exact: true }).waitFor()
    await firstCard.getByText(/今天 \d{2}:\d{2}/).waitFor()
    assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false')
    const firstBody = firstCard.locator('.pw-evo-review-collapse')
    assert.equal(await firstBody.getAttribute('aria-hidden'), 'true')
    assert.ok(((await firstBody.boundingBox())?.height ?? 0) < 1, 'cards start collapsed')
    await firstToggle.click()
    assert.equal(await firstToggle.getAttribute('aria-expanded'), 'true')
    assert.equal(await firstBody.getAttribute('aria-hidden'), 'false')
    await page.getByText('先说明验收标准，减少往返确认', { exact: true }).waitFor({ state: 'visible' })
    await page.waitForTimeout(260)
    assert.ok((await firstBody.boundingBox()).height > 1)
    await firstToggle.click()
    assert.equal(await firstToggle.getAttribute('aria-expanded'), 'false')
    await page.waitForTimeout(260)
    assert.ok(((await firstBody.boundingBox())?.height ?? 0) < 1)

    await page.getByLabel('复盘时间范围').selectOption('monthly')
    await page.getByRole('button', { name: '开始复盘', exact: true }).click()
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-review article').length === 2)
    assert.equal(reviewPosts.at(-1).period, 'monthly')
    await page.getByText('2026年10月15日 – 11月14日 月复盘', { exact: true }).waitFor()
    assert.deepEqual(
      await page.locator('#pw-evo-panel-review article button[aria-expanded]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-expanded'))),
      ['false', 'false'],
    )
    assert.deepEqual(
      await page.locator('#pw-evo-panel-review article .pw-evo-review-collapse').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-hidden'))),
      ['true', 'true'],
    )

    await page.getByLabel('复盘 cron 表达式').fill('invalid')
    await page.getByLabel('复盘 cron 表达式').press('Enter')
    await page.getByRole('alert').filter({ hasText: '请填写有效的五段式 cron 表达式' }).waitFor()
    assert.equal(await page.getByLabel('复盘 cron 表达式').inputValue(), 'invalid')
    await page.getByLabel('复盘 cron 表达式').fill('0 21 * * 5')
    await page.getByLabel('复盘 cron 表达式').press('Enter')
    await page.waitForFunction(() => !document.querySelector('input[aria-label="复盘 cron 表达式"]')?.disabled)
    await page.getByRole('switch', { name: '启用 AI 复盘定时任务', exact: true }).click()
    await page.getByText(/下次运行：/).waitFor()
    assert.equal(reviewPosts.at(-1).enabled, true)
    assert.equal(reviewResults.length, 2)
    const firstRecord = page.locator('#pw-evo-panel-review article').first()
    await firstRecord.locator('button[aria-expanded]').click()
    await firstRecord.getByText('会话依据', { exact: true }).click()
    await firstRecord.getByText('会话 1 · codex · 讨论需求表达', { exact: true }).waitFor()
    await page.waitForTimeout(260)
    await page.screenshot({ path: join(output, 'evolution-review-expanded-1440.png'), fullPage: true })
    await firstRecord.locator('button[aria-expanded]').click()
    await page.waitForTimeout(260)
    for (const width of [1440, 420]) {
      await page.setViewportSize({ width, height: 900 })
      await page.waitForTimeout(80)
      assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
      await page.screenshot({ path: join(output, 'evolution-review-' + width + '.png'), fullPage: true })
      const pathInput = reviewStorage.getByLabel('填写复盘保存位置', { exact: true })
      await pathInput.waitFor()
      assert.equal(await pathInput.inputValue(), '')
      assert.equal(await reviewStorage.getByRole('button', { name: '修改', exact: true }).count(), 0)
      assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
      await page.screenshot({ path: join(output, 'evolution-review-path-add-' + width + '.png'), fullPage: true })
    }
    await page.getByRole('tab', { name: '项目问题', exact: true }).click()
  })
  await check('evolution lists cap initial records and reveal more in batches', async () => {
    evolution = Array.from({ length: 8 }, (_, index) => ({
      id: 'limit-' + index,
      title: '限制测试问题 ' + (index + 1),
      area: '测试',
      body: '记录 ' + (index + 1),
      createdAt: new Date(now - index * 60000).toISOString(),
      attachments: [],
    }))
    reviewResults = Array.from({ length: 8 }, (_, index) => ({
      id: 'limit-review-' + index,
      period: 'weekly',
      range: { start: now - 7 * 86400000, end: now },
      generatedAt: new Date(now - index * 60000).toISOString(),
      trigger: 'manual',
      sessions: 1,
      turns: 1,
      text: '# 限制测试复盘 ' + (index + 1),
      references: [],
    }))
    await mount('evolution')
    const projectPanel = page.locator('#pw-evo-panel-project')
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-project article').length === 6)
    assert.equal(await projectPanel.locator('article').count(), 6)
    assert.equal(await projectPanel.getByRole('button', { name: '显示更多（剩余 2 条）', exact: true }).count(), 1)
    await projectPanel.getByRole('button', { name: '显示更多（剩余 2 条）', exact: true }).click()
    assert.equal(await projectPanel.locator('article').count(), 8)
    assert.equal(await projectPanel.getByRole('button', { name: '收起', exact: true }).count(), 1)
    await projectPanel.getByRole('button', { name: '收起', exact: true }).click()
    assert.equal(await projectPanel.locator('article').count(), 6)

    await page.getByRole('tab', { name: 'AI 使用复盘', exact: true }).click()
    const reviewPanel = page.locator('#pw-evo-panel-review')
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-review article').length === 6)
    assert.equal(await reviewPanel.getByRole('button', { name: '显示更多（剩余 2 条）', exact: true }).count(), 1)
    await reviewPanel.getByRole('button', { name: '显示更多（剩余 2 条）', exact: true }).click()
    assert.equal(await reviewPanel.locator('article').count(), 8)
    assert.equal(await reviewPanel.getByRole('button', { name: '收起', exact: true }).count(), 1)
    await reviewPanel.getByRole('button', { name: '收起', exact: true }).click()
    assert.equal(await reviewPanel.locator('article').count(), 6)

    evolution = structuredClone(evolutionItems)
    reviewResults = []
  })
  await check('evolution review cards can be removed with confirmation', async () => {
    reviewResults = [0, 1].map(index => ({
      id: 'remove-review-' + index,
      period: 'weekly',
      range: { start: now - 7 * 86400000, end: now },
      generatedAt: new Date(now - index * 60000).toISOString(),
      trigger: 'manual',
      sessions: 1,
      turns: 1,
      text: '# 移除测试复盘 ' + (index + 1),
      references: [],
    }))
    await mount('evolution')
    await page.getByRole('tab', { name: 'AI 使用复盘', exact: true }).click()
    const reviewPanel = page.locator('#pw-evo-panel-review')
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-review article').length === 2)
    const first = reviewPanel.locator('article').first()
    await first.locator('button[aria-expanded]').click()
    await first.getByRole('button', { name: '移除', exact: true }).click()
    await first.getByText('移除这张复盘？', { exact: true }).waitFor()
    await first.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(reviewResults.length, 2)
    await first.getByRole('button', { name: '移除', exact: true }).click()
    await first.getByRole('button', { name: '确认移除', exact: true }).click()
    await page.waitForFunction(() => document.querySelectorAll('#pw-evo-panel-review article').length === 1)
    assert.equal(reviewResults.length, 1)
    assert.equal(reviewPosts.at(-1).action, 'remove')
    reviewResults = []
  })
  await check('report annotation respects composition input and saves by Enter without losing the document', async () => {
    await mount('daily-report')
    await page.getByRole('button', { name: '整篇批注', exact: true }).click()
    const input = page.getByLabel('整篇批注内容')
    for (const width of [1440, 420]) {
      await page.setViewportSize({ width, height: 900 })
      const composer = page.locator('.pw-rep-annotations').locator('textarea').locator('..')
      const save = composer.getByRole('button', { name: '保存', exact: true })
      const cancel = composer.getByRole('button', { name: '取消', exact: true })
      await save.scrollIntoViewIfNeeded()
      assert.equal(await save.evaluate(node => getComputedStyle(node).whiteSpace), 'nowrap')
      assert.equal(await cancel.evaluate(node => getComputedStyle(node).whiteSpace), 'nowrap')
      assert.equal(await composer.getByText('Enter 保存 · Shift+Enter 换行', { exact: true }).count(), 0)
      const buttonAppearance = node => {
        const { backgroundColor, borderTopColor, height } = getComputedStyle(node)
        return { backgroundColor, borderTopColor, height }
      }
      assert.deepEqual(await save.evaluate(buttonAppearance), await cancel.evaluate(buttonAppearance))
      assert.equal(await composer.evaluate(node => getComputedStyle(node).boxShadow), 'none')
      await page.screenshot({ path: join(output, 'annotation-composer-' + width + '.png') })
    }
    await input.fill('保留结论，并补充验证依据。')
    await input.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })))
    assert.equal(annotationPosts.length, 0, 'composition Enter does not submit')
    await input.press('Enter')
    await page.locator('.pw-rep-note').first().getByText('保留结论，并补充验证依据。', { exact: true }).waitFor()
    assert.equal(annotationPosts.length, 1)
    assert.equal(annotationPosts[0].scope, 'work')
    await page.waitForFunction(() => document.activeElement?.textContent === '＋整篇批注')
    assert.equal(await page.locator('.pw-rep-doc').count(), 1)
    reportAnnotations = []
  })
  await check('annotation edit and deletion use visible button groups with cancellable confirmation', async () => {
    reportAnnotations = [{ id: 'edit-note', kind: 'overall', note: '详情需要写清具体改动和结果。', status: 'open', createdAt: new Date(now).toISOString() }]
    await mount('session-sync')
    await mount('daily-report')
    await page.setViewportSize({ width: 420, height: 900 })
    const item = page.locator('.pw-rep-note')
    await item.getByRole('button', { name: '编辑', exact: true }).waitFor()
    assert.equal(await item.getByRole('button', { name: '编辑', exact: true }).evaluate(node => getComputedStyle(node).borderTopStyle), 'solid')
    await item.getByRole('button', { name: '编辑', exact: true }).click()
    await page.getByLabel('修改批注').fill('保留必要背景，用完整句子说明结果。')
    await item.getByRole('button', { name: '保存修改', exact: true }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'annotation-edit-420.png') })
    await item.getByRole('button', { name: '保存修改', exact: true }).click()
    await item.getByText('保留必要背景，用完整句子说明结果。', { exact: true }).waitFor()
    await item.getByRole('button', { name: '删除', exact: true }).click()
    await item.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(reportAnnotations.length, 1)
    await item.getByRole('button', { name: '删除', exact: true }).click()
    await item.getByRole('button', { name: '确认删除', exact: true }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'annotation-delete-420.png') })
    await item.getByRole('button', { name: '确认删除', exact: true }).click()
    await page.getByText('还没有批注', { exact: true }).waitFor()
    assert.equal(reportAnnotations.length, 0)
  })
  await check('annotation revision stays in the rail, preserves failures and supports successive rounds', async () => {
    reportAnnotations = [
      { id: 'pending-1', kind: 'inline', quote: '完成项目功能', note: '补充最终产出。', status: 'open', createdAt: new Date(now).toISOString() },
      { id: 'old-1', kind: 'overall', note: '按项目组织内容。', status: 'resolved', createdAt: new Date(now).toISOString() },
    ]
    await mount('session-sync')
    await mount('daily-report')
    await ready()
    const button = page.getByRole('button', { name: '按 1 条批注修改报告', exact: true })
    await button.waitFor()
    assert.equal(await page.getByText('按项目组织内容。', { exact: true }).count(), 0, 'history collapsed')
    const pendingCard = page.locator('.pw-rep-note').filter({ hasText: '补充最终产出。' })
    assert.ok((await pendingCard.boundingBox()).y < (await button.boundingBox()).y, 'revision action follows pending comments')
    for (const width of [1440, 420]) {
      await page.setViewportSize({ width, height: 900 })
      await pendingCard.scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(output, 'annotation-default-' + width + '.png') })
    }
    revisionFails = true
    await button.click()
    await page.getByRole('alert').filter({ hasText: '修改失败，原文和批注已保留' }).waitFor()
    assert.equal(await page.getByText('补充最终产出。', { exact: true }).count(), 1)
    revisionFails = false
    const request = holdAPI('/report/revise')
    await button.click()
    await request.entered
    assert.ok(await page.getByRole('button', { name: '修改中…', exact: true }).isDisabled())
    assert.equal(await page.getByText(/正在按当前报告的待处理批注修改/).count(), 0)
    request.release()
    await page.getByText('产出：已按批注整理。', { exact: true }).waitFor()
    await page.getByRole('button', { name: /已用于修改的批注 · 2/ }).click()
    assert.ok((await page.getByRole('button', { name: /已用于修改的批注 · 2/ }).boundingBox()).y > (await page.getByRole('button', { name: '按批注修改报告', exact: true }).boundingBox()).y, 'history follows the revision action')
    await page.getByText('补充最终产出。', { exact: true }).waitFor()
    const old = page.locator('.pw-rep-note').filter({ hasText: '按项目组织内容。' })
    await old.getByRole('button', { name: '重新处理', exact: true }).click()
    await button.waitFor()
    assert.equal(revisionPosts[0].sha, 'mock')
    for (const width of [1440, 1024, 420]) {
      await page.setViewportSize({ width, height: 900 })
      await button.scrollIntoViewIfNeeded()
      assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
      await page.screenshot({ path: join(output, 'report-revision-' + width + '.png') })
    }
    await button.click()
    await page.getByRole('button', { name: '按批注修改报告', exact: true }).waitFor()
    assert.ok(await page.getByRole('button', { name: '按批注修改报告', exact: true }).isDisabled())
    reportAnnotations = []
    revisionText = null
  })
  await check('all three panels fit wide, middle and narrow containers with real content', async () => {
    evolution = structuredClone(evolutionItems)
    for (const width of [1440, 1024, 420]) {
      await page.setViewportSize({ width, height: 900 })
      for (const key of ['session-sync', 'daily-report', 'evolution']) {
        await mount(key)
        if (key === 'evolution') await page.getByRole('heading', { name: evolutionItems[0].title }).waitFor()
        else await ready()
        await page.locator('.pw-panel').evaluate(node => { node.scrollTop = 0 })
        assert.ok(await page.locator('.pw-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), key + ' overflow at ' + width)
        if (key === 'daily-report' && width === 420) {
          const rail = await page.locator('.pw-rep-rail').boundingBox()
          const body = await page.locator('.pw-rep-body').boundingBox()
          const bodyPadding = await page.locator('.pw-rep-body').evaluate(node => {
            const style = getComputedStyle(node)
            return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
          })
          assert.ok(Math.abs(rail.width - body.width + bodyPadding) <= 1, 'narrow annotation rail fills the padded container')
        }
        await page.screenshot({ path: join(output, key + '-' + width + '.png') })
        if (key === 'evolution' && width === 420) {
          await page.locator('#pw-evo-panel-project article').first().getByRole('button', { name: '编辑', exact: true }).click()
          await page.getByLabel('问题描述').fill('保留截图、文字和窄容器下的编辑距离。')
          await page.getByRole('button', { name: '保存卡片' }).scrollIntoViewIfNeeded()
          await page.screenshot({ path: join(output, 'evolution-editor-420.png') })
          await page.getByRole('button', { name: '取消' }).click()
        }
      }
    }
    evolution = []
    await mount('session-sync')
    await mount('evolution')
    await page.getByText('还没有记录。问题、想法或截图都可以先放在这里。').waitFor()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.locator('.pw-panel').evaluate(node => { node.scrollTop = 0 })
    await page.screenshot({ path: join(output, 'evolution-empty-420.png') })
  })
  await check('panel remounts paint cached content before slow status requests finish', async () => {
    const waitForStatus = path => page.waitForResponse(response => new URL(response.url()).pathname === path)
    const assertLoaded = async path => {
      const response = waitForStatus(path)
      const hold = holdAPI(path)
      await mount(path === '/report/status' ? 'daily-report'
        : path === '/session-sync/status' ? 'session-sync' : 'evolution')
      await hold.entered
      await paint()
      assert.equal(await page.getByText(/正在读取|读取中…/).count(), 0, `${path} should render cached content immediately`)
      hold.release()
      await response
    }

    await assertLoaded('/report/status')
    assert.equal(await page.getByRole('heading', { name: '工作日报', exact: true }).count(), 1)

    await assertLoaded('/session-sync/status')
    assert.equal(await page.getByLabel('cron 表达式', { exact: true }).count(), 1)

    await assertLoaded('/evolution/status')
    await page.getByText('还没有记录。问题、想法或截图都可以先放在这里。').waitFor()

    const response = waitForStatus('/report/interaction-review/status')
    const hold = holdAPI('/report/interaction-review/status')
    await page.getByRole('tab', { name: 'AI 使用复盘', exact: true }).click()
    await hold.entered
    await paint()
    assert.equal(await page.getByText('正在读取复盘记录…', { exact: true }).count(), 0)
    hold.release()
    await response
  })
  assert.deepEqual(errors, [], 'browser errors')
  assert.deepEqual(httpErrors, [{ path: '/session-sync/config', status: 400 }, { path: '/session-sync/config', status: 400 }], 'only intentional invalid cron/path requests may fail')
  console.log(`${checks} browser checks passed; screenshots: ${output}`)
} catch (error) {
  console.error('Browser diagnostics:', JSON.stringify({ errors, httpErrors }))
  await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {})
  throw error
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
