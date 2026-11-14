/** Sidebar PDSH group, rendered by the real client bundles.
 * NODE_PATH must include Playwright. --deps points to a directory containing react/react-dom.
 * node workspace-nav.browser.mjs --deps <dependency project> [--output <screenshots>]
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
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
  '/archive.js': join(root, 'packages/plugin-archive/client.js'),
  '/report.js': join(root, 'packages/plugin-daily-report/client.js'),
  '/evolution.js': join(root, 'packages/plugin-evolution/client.js'),
  '/nav.js': join(root, 'packages/plugin-workspace-nav/client.js'),
}

const pageHtml = (skip, wide) => {
  const scripts = ['archive', 'report', 'evolution', 'nav']
    .filter(key => !skip.includes(key))
    .map(key => `<script src="/${key}.js"></script>`)
    .join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
html,body,#root{height:100%;margin:0}
body{font-family:system-ui,sans-serif;background:#eef0f4;color:#6b7280}
.shell{height:100%;display:flex}
.side{width:220px;background:#fff;border-right:1px solid rgba(0,0,0,.08);padding:12px;font-size:12px;color:#9ca3af}
.main{flex:1;padding:32px;font-size:13px}
</style><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>
window.navEntries={};window.mainPanels={};window.selected=null;window.listeners=new Set();
window.fakeLayout={selectPanel(id){window.selected=id}};
window.footer=null;
const fakeSlots={
  inject(name,fn){const dispose=fn();return typeof dispose==='function'?dispose:()=>{}},
  register(slot,render){
    if(slot.name==='main')mainPanels[slot.key]=render;
    if(slot.name==='workspace.nav.entry')navEntries[slot.id]={options:slot,component:render};
    if(slot.name==='sidebar.footer.action')footer={options:slot,render};
    listeners.forEach(fn=>fn());
    return ()=>{};
  },
  entriesOfSlot(name){return name==='workspace.nav.entry'?Object.values(navEntries):[]},
  subscribe(name,fn){listeners.add(fn);return ()=>listeners.delete(fn)}
};
window.__ModuleLoader__={load(spec){spec.factory(()=>React).apply({slots:fakeSlots,get:()=>fakeLayout,layout:fakeLayout})}};
</script>${scripts}<script>
const root=ReactDOM.createRoot(document.getElementById('root'));
root.render(React.createElement('div',{className:'shell'},
  React.createElement('div',{className:'side'},footer?footer.render({wide:${wide}}):'侧边栏'),
  React.createElement('div',{className:'main'},'工作区')
));
</script></body></html>`
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(pageHtml((url.searchParams.get('skip') || '').split(',').filter(Boolean), url.searchParams.get('wide') !== '0'))
      return
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.end(assets[url.pathname] ? await readFile(assets[url.pathname]) : '')
  } catch {
    res.writeHead(500)
    res.end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const output = resolve(arg('--output', '.fixtures/workspace-nav'))
await mkdir(output, { recursive: true })
const origin = `http://127.0.0.1:${server.address().port}`

let checks = 0
const check = async (name, operation) => {
  await operation()
  checks += 1
  console.log('PASS ' + name)
}
const collectErrors = page => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  return errors
}

const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = collectErrors(page)
try {
  await page.goto(origin)
  await page.getByRole('button', { name: 'PDSH' }).waitFor()

  await check('sidebar footer renders the group registered by the panel plugins', async () => {
    assert.equal(await page.evaluate(() => Object.keys(window.navEntries).length), 4)
    assert.equal(await page.locator('.pw-pdsh-item').count(), 0)
    assert.equal(await page.getByRole('button', { name: 'PDSH' }).getAttribute('aria-expanded'), 'false')
  })

  await check('expanding the group lists the four entries in plugin order', async () => {
    await page.getByRole('button', { name: 'PDSH' }).click()
    assert.equal(await page.getByRole('button', { name: 'PDSH' }).getAttribute('aria-expanded'), 'true')
    assert.deepEqual(await page.locator('.pw-pdsh-item').allTextContents(), ['归档', '报告', '会话', '自进化'])
  })

  await check('entries open their own panels and collapse the group', async () => {
    await page.getByRole('button', { name: '报告', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'daily-report')
    assert.equal(await page.locator('.pw-pdsh-item').count(), 0)
    await page.getByRole('button', { name: 'PDSH' }).click()
    await page.getByRole('button', { name: '自进化', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'evolution')
  })

  await page.getByRole('button', { name: 'PDSH' }).click()
  await page.evaluate(() => document.activeElement?.blur())
  await page.screenshot({ path: join(output, 'workspace-nav-expanded.png') })

  const rail = await browser.newPage({ viewport: { width: 900, height: 900 } })
  const railErrors = collectErrors(rail)
  await rail.goto(origin + '?wide=0')
  await check('collapsed sidebar opens its panel picker and supports keyboard dismissal', async () => {
    assert.equal(await rail.locator('.pw-pdsh-rail').count(), 1)
    assert.equal(await rail.locator('.pw-pdsh-head').count(), 0)
    assert.equal(await rail.locator('.pw-pdsh-item').count(), 0)
    await rail.screenshot({ path: join(output, 'workspace-nav-rail.png') })
    const trigger = rail.getByRole('button', { name: 'PDSH', exact: true })
    await trigger.click()
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    assert.deepEqual(await rail.locator('.pw-pdsh-item').allTextContents(), ['归档', '报告', '会话', '自进化'])
    await rail.getByRole('button', { name: '报告', exact: true }).focus()
    await rail.keyboard.press('Escape')
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    assert.equal(await trigger.evaluate(node => document.activeElement === node), true)
    await trigger.click()
    await rail.getByRole('button', { name: '会话', exact: true }).click()
    assert.equal(await rail.evaluate(() => window.selected), 'session-sync')
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(railErrors, [])
  })

  const withoutNav = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const navErrors = collectErrors(withoutNav)
  await withoutNav.goto(origin + '?skip=nav')
  await withoutNav.waitForTimeout(200)
  await check('without the navigation plugin the panel bundles still load cleanly', async () => {
    assert.equal(await withoutNav.locator('.pw-pdsh').count(), 0)
    assert.deepEqual(navErrors, [])
  })

  assert.deepEqual(errors, [], 'browser errors')
  console.log(`${checks} checks passed; screenshots: ${output}`)
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
