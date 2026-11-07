/** Real browser screenshots of the report panel at three widths.
 * NODE_PATH must include Playwright. --deps points to a directory containing react/react-dom.
 * node report-shots.mjs --deps <dependency project> [--output <screenshots>]
 */
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const arg = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const root = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(import.meta.url)
const dependencies = createRequire(resolve(arg('--deps', root), 'package.json'))
const { chromium } = require('playwright')
const assets = {
  '/react.js': join(dirname(dependencies.resolve('react/package.json')), 'umd/react.development.js'),
  '/react-dom.js': join(dirname(dependencies.resolve('react-dom/package.json')), 'umd/react-dom.development.js'),
  '/report.js': join(root, 'packages/plugin-daily-report/client.js'),
}
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa}</style>
<div id="root"></div><script src="/react.js"></script><script src="/react-dom.js"></script><script>
window.panels={};window.__ModuleLoader__={load(spec){spec.factory(()=>React).apply({slots:{inject(name,fn){fn()},register(slot,render){if(slot.name==='main')panels[slot.key]=render;return()=>{}}}})}};
const root=ReactDOM.createRoot(document.getElementById('root'));window.mount=(key,token)=>{document.getElementById('root').dataset.mounted='';root.render(React.createElement(React.Fragment,{key:key+':'+(token||0)},panels[key]()));requestAnimationFrame(()=>requestAnimationFrame(()=>{document.getElementById('root').dataset.mounted=String(token||0)}))};
</script><script src="/report.js"></script></html>`
const server = createServer(async (req, res) => {
  try {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8')
    res.end(req.url === '/' ? html : assets[req.url] ? await readFile(assets[req.url]) : '')
  } catch { res.writeHead(500); res.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const output = resolve(arg('--output', '.fixtures/report-shots'))
await mkdir(output, { recursive: true })

const now = Date.now()
const longBody = [
  '## 项目进展',
  '',
  '### 个人工作台',
  '- 完成报告批注：选中正文即可留下意见，批注与正文分开保存，改稿后按原句重新定位。',
  '- 批注列表支持编辑、删除；批注只属于写下它的那版稿子，重新生成的新稿不继承旧批注。',
  '- 修复了切换工作/学习空间时正文短暂空白的问题，切换过程中保留当前内容。',
  '- 把「立即生成」的耗时从 41 s 降到 12 s，主要来自会话读取的并发改造。',
  '',
  '### 数据看板',
  '- 接通 Quick BI 的周报数据，补齐上周缺失的三张图表。',
  '- 与产品确认留存口径，等待下周数据验证后再决定是否写进月报。',
  '- 把首页的筛选条件从四个收敛到两个，减少一次点击。',
  '',
  '## 待确认与疑问',
  '- 周报里是否需要保留「耗时」这类过程指标？',
  '- 月报的评审时间是否沿用每月 1 日？',
  '- 学习空间的项目是否也需要在周报里单独成段？',
  '',
  '## 下周计划',
  '- 完成批注的跨版本对比，并补一版窄屏适配。',
  '- 与数据团队对齐月报口径。',
].join('\n')
const entries = [
  { id: 'a1', kind: 'overall', quote: '', note: '整体节奏可以，但开头缺一句结论，领导需要先看到结果。', createdAt: new Date(now - 3600_000).toISOString(), anchorState: 'current', heading: '' },
  { id: 'a2', kind: 'inline', quote: '完成报告批注：选中正文即可留下意见', note: '这里补一句上线时间。', createdAt: new Date(now - 1800_000).toISOString(), anchorState: 'current', heading: '个人工作台' },
  { id: 'a3', kind: 'inline', quote: '把「立即生成」的耗时从 41 s 降到 12 s', note: '这个数和方法对不上，确认后再写。', createdAt: new Date(now - 900_000).toISOString(), anchorState: 'current', heading: '个人工作台' },
]
const status = {
  ok: true, scope: 'work', period: 'daily', key: '2026-11-01', isCurrent: true, hasReport: true,
  prevKey: '2026-10-31', nextKey: null, shortLabel: { text: '2026-11-01', weekday: '星期日' },
  drafts: [{ at: now - 600_000 }], text: '# 2026年11月1日 工作日报\n\n' + longBody,
  filePath: 'D:\\Reports\\work\\daily\\2026-11-01\\draft.md',
  config: {
    schedule: { enabled: true, cron: '30 19 * * *', nextRunAt: now + 3 * 3600_000 },
    schedules: { work: { daily: { enabled: true, cron: '30 19 * * *', nextRunAt: now + 3 * 3600_000 } }, study: { daily: { enabled: false, cron: '30 19 * * *' } } },
    projects: [{ id: 'p1', path: 'D:\\WorkingSet\\个人工作台', scope: 'work', name: '个人工作台' }],
    sources: [{ id: 'dsh', kind: 'dsh', builtin: true, readable: true }, { id: 'sync', kind: 'sync', path: 'D:\\SessionArchive', readable: true }],
    outputs: [{ path: 'D:\\Reports', primary: true, readable: true }],
  },
  meta: { stats: { sessions: 18, errors: 0 }, counts: { dsh: 12, codex: 6 }, durationMs: 12_400 },
}

let generated = 0
let failNextGenerate = false
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
const errors = []
page.on('pageerror', error => errors.push(error.message))
// 错误态截图会故意请求一次 500，不算页面错误。
page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource:.*500/.test(message.text())) errors.push(message.text()) })
await page.route('**/report/**', async route => {
  const url = new URL(route.request().url())
  if (url.pathname === '/report/annotations') return route.fulfill({ json: { ok: true, items: entries, draftSha: 'mock' } })
  if (url.pathname === '/report/annotations/edit') return route.fulfill({ json: { ok: true, items: entries } })
  if (url.pathname === '/report/annotations/remove') return route.fulfill({ json: { ok: true, items: entries } })
  if (url.pathname === '/report/config') return route.fulfill({ json: { ok: true } })
  if (url.pathname === '/report/generate') {
    if (failNextGenerate) return route.fulfill({ status: 500, json: { ok: false, error: '生成失败：模型返回为空' } })
    generated += 1
    return route.fulfill({ json: { ok: true, text: status.text, key: status.key } })
  }
  const key = url.searchParams.get('key') || '2026-11-01'
  const isCurrent = key === '2026-11-01'
  return route.fulfill({ json: {
    ...status, key, isCurrent,
    shortLabel: { text: key, weekday: isCurrent ? '星期日' : '星期六' },
    prevKey: { '2026-11-01': '2026-10-31', '2026-10-31': '2026-10-30' }[key] || null,
    nextKey: isCurrent ? null : '2026-11-01',
    filePath: 'D:\\Reports\\work\\daily\\' + key + '\\draft.md',
  } })
})
await page.goto(`http://127.0.0.1:${server.address().port}`)
let mountToken = 0
const mount = async () => {
  mountToken += 1
  await page.evaluate(token => window.mount('daily-report', token), mountToken)
  await page.waitForFunction(token => document.getElementById('root')?.dataset.mounted === String(token), mountToken)
  await page.getByRole('heading', { level: 1, name: '报告' }).waitFor()
  await page.waitForFunction(() => !document.querySelector('header button')?.disabled)
}
const shot = async (name, width) => {
  await page.setViewportSize({ width, height: width < 600 ? 900 : 1000 })
  const hack = await page.addStyleTag({ content: '.pw-panel{height:auto!important;overflow:visible!important}' })
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(output, `${name}-${width}.png`), fullPage: true })
  await hack.evaluate(node => node.remove())
  console.log(`SHOT ${name} @ ${width}`)
}
const ensurePreview = async () => {
  if (!(await page.locator('.pw-rep-doc').count())) await page.getByRole('button', { name: '预览', exact: true }).click()
  await page.locator('.pw-rep-doc').waitFor()
}
const selectPhrase = async phrase => {
  await page.evaluate(text => {
    const root = document.querySelector('.pw-rep-preview')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const at = node.textContent.indexOf(text)
      if (at !== -1) {
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + text.length)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        return
      }
    }
  }, phrase)
}
const openInlineComposer = async () => {
  await selectPhrase('完成报告批注')
  await page.getByRole('button', { name: '批注', exact: true }).click()
  const placement = await page.evaluate(() => {
    const composer = document.querySelector('.pw-rep-annotations textarea')
    const rect = composer?.getBoundingClientRect()
    return { composerTop: rect ? Math.round(rect.top) : null, viewport: window.innerHeight, inView: rect ? rect.top < window.innerHeight && rect.bottom > 0 : false }
  })
  await page.getByLabel('批注内容').fill('这里补一句上线时间，以及灰度范围。')
  return placement
}
try {
  for (const width of [1440, 1024, 420]) {
    await mount()
    await ensurePreview()
    await shot('open', width)
    await page.getByRole('button', { name: '收起', exact: true }).click()
    await shot('collapsed', width)
    await page.getByRole('button', { name: '预览', exact: true }).click()
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  await mount()
  await ensurePreview()
  await page.getByRole('button', { name: '整体批注' }).click()
  await page.getByLabel('整体批注内容').fill('这一期的开头建议先给结论，再展开项目细节；另外下周计划里「跨版本对比」的验收口径还不清楚。')
  await shot('composer', 1440)
  await page.getByRole('button', { name: '取消', exact: true }).first().click()
  await page.getByRole('heading', { level: 1, name: '报告' }).waitFor()
  // Inline composer: select text in the preview and click the floating 批注 button.
  let placement = await openInlineComposer()
  console.log('inline composer @1440', JSON.stringify(placement))
  await shot('inline-composer', 1440)
  await page.getByRole('button', { name: '取消批注' }).click()
  await page.setViewportSize({ width: 420, height: 900 })
  placement = await openInlineComposer()
  console.log('inline composer @420', JSON.stringify(placement))
  await shot('inline-composer', 420)
  await page.getByRole('button', { name: '取消批注' }).click()
  // Empty state: no annotations.
  entries.length = 0
  await mount()
  await ensurePreview()
  await shot('empty', 1440)
  // Error: generation fails.
  failNextGenerate = true
  await page.getByRole('button', { name: '立即生成' }).click()
  await page.getByRole('alert').filter({ hasText: '生成失败' }).waitFor()
  await shot('error', 1440)
  // Narrow empty + composer.
  await page.setViewportSize({ width: 420, height: 900 })
  await shot('error', 420)
  // 长正文滚动时批注栏吸附
  await page.setViewportSize({ width: 1440, height: 900 })
  await mount()
  await ensurePreview()
  await page.locator('.pw-panel').evaluate(node => { node.scrollTop = 520 })
  await page.waitForTimeout(120)
  await page.screenshot({ path: join(output, 'scrolled-1440.png') })
  const railTop = await page.locator('.pw-rep-rail').evaluate(node => Math.round(node.getBoundingClientRect().top))
  console.log('rail top after scroll', railTop)
  await page.getByRole('button', { name: '上一期', exact: true }).click()
  await page.getByText('D:\\Reports\\work\\daily\\2026-10-31\\draft.md', { exact: true }).waitFor()
  await page.screenshot({ path: join(output, 'history-1440.png') })
  await page.setViewportSize({ width: 420, height: 900 })
  await page.screenshot({ path: join(output, 'history-420.png') })
} finally {
  await page.evaluate(() => 0).catch(() => {})
  await writeFile(join(output, 'console-errors.txt'), errors.join('\n'), 'utf8').catch(() => {})
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
console.log(`screenshots: ${output}`)
if (errors.length) console.log('console errors:\n' + errors.join('\n'))
