/** Title-bar navigation and Feishu strip, rendered by the real client bundles.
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
  '/feishu.js': join(root, 'packages/plugin-feishu-lab/client.js'),
  '/nav.js': join(root, 'packages/plugin-workspace-nav/client.js'),
}

const pageHtml = (skip) => {
  const scripts = ['archive', 'report', 'evolution', 'feishu', 'nav']
    .filter(key => !skip.includes(key))
    .map(key => `<script src="/${key}.js"></script>`)
    .join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
html,body,#root{height:100%;margin:0}
body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#eef0f4;color:#6b7280}
.shell{height:100%;display:grid;grid-template-columns:220px 1fr;grid-template-rows:40px 1fr;grid-template-areas:"title title" "side main"}
.titlebar{grid-area:title;display:flex;align-items:center;gap:16px;padding:0 12px;background:#fff;border-bottom:1px solid rgba(0,0,0,.08)}
.menu{display:flex;gap:12px;font-size:12px;color:#6b7280}
.window{margin-left:auto;display:flex;height:40px}
.window span{width:46px;display:grid;place-items:center;font-size:14px;color:#6b7280}
.side{grid-area:side;background:#fff;border-right:1px solid rgba(0,0,0,.08);padding:12px;font-size:12px;color:#9ca3af}
.main{grid-area:main;padding:32px;font-size:13px}
</style><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>
window.overlays=[];window.navEntries={};window.mainPanels={};window.selected=null;window.listeners=new Set();
window.fakeLayout={selectPanel(id){window.selected=id}};
const fakeSlots={
  inject(name,fn){const dispose=fn();return typeof dispose==='function'?dispose:()=>{}},
  register(slot,render){
    if(slot.name==='main')mainPanels[slot.key]=render;
    if(slot.name==='workspace.nav.entry')navEntries[slot.id]={options:slot,component:render};
    if(slot.name==='shell.overlay')overlays.push({options:slot,render});
    listeners.forEach(fn=>fn());
    return ()=>{};
  },
  entriesOfSlot(name){return name==='workspace.nav.entry'?Object.values(navEntries):[]},
  subscribe(name,fn){listeners.add(fn);return ()=>listeners.delete(fn)}
};
window.__ModuleLoader__={load(spec){spec.factory(()=>React).apply({slots:fakeSlots,get:()=>fakeLayout,layout:fakeLayout})}};
</script>${scripts}<script>
localStorage.getItem('feishu-lab:accounts')||localStorage.setItem('feishu-lab:accounts',JSON.stringify({accounts:[{name:'麦麦',active:true},{name:'测试号',active:false}],active:'麦麦',at:new Date().toISOString()}));
const root=ReactDOM.createRoot(document.getElementById('root'));
root.render(React.createElement('div',{className:'shell'},
  React.createElement('div',{className:'titlebar'},
    React.createElement('div',{className:'menu'},React.createElement('span',null,'应用'),React.createElement('span',null,'编辑')),
    React.createElement('div',{className:'window'},React.createElement('span',null,'—'),React.createElement('span',null,'□'))
  ),
  React.createElement('div',{className:'side'},'侧边栏'),
  React.createElement('div',{className:'main'},'工作区'),
  overlays.map((entry,index)=>React.createElement(React.Fragment,{key:index},entry.render()))
));
</script></body></html>`
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(pageHtml((url.searchParams.get('skip') || '').split(',').filter(Boolean)))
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

async function prepare(page) {
  await page.route('**/feishu-lab/feishu/state', route => route.fulfill({ json: { ok: true, running: true, windowFound: true, locked: false, active: '麦麦' } }))
  await page.route('**/feishu-lab/feishu/switch', route => route.fulfill({ json: { ok: true } }))
  await page.route('**/feishu-lab/feishu/accounts', route => route.fulfill({ json: { ok: true, accounts: [{ name: '麦麦', active: true }, { name: '测试号', active: false }], active: '麦麦' } }))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  return errors
}

let checks = 0
const check = async (name, operation) => {
  await operation()
  checks += 1
  console.log('PASS ' + name)
}

const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = await prepare(page)
try {
  await page.goto(origin)
  await page.getByRole('button', { name: '报告', exact: true }).waitFor()

  await check('title bar renders five navigation entries registered by the panel plugins', async () => {
    assert.deepEqual(
      await page.locator('.pw-ws-nav-item').allTextContents(),
      ['归档', '报告', '会话', '自进化', '工作台'],
    )
    assert.equal(await page.evaluate(() => Object.keys(window.navEntries).length), 5)
  })

  await check('navigation entries open their own panels', async () => {
    await page.getByRole('button', { name: '报告', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'daily-report')
    await page.getByRole('button', { name: '归档', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'archive')
  })

  await check('feishu strip keeps accounts only and sits left of the window controls', async () => {
    const bar = page.locator('.pw-topbar')
    await bar.waitFor()
    assert.equal(await bar.getByRole('button', { name: /归档|报告|会话|自进化/ }).count(), 0)
    assert.equal(await bar.getByText('飞书', { exact: true }).count(), 1)
    assert.equal(await bar.getByRole('button', { name: /飞书账号/ }).count(), 2)
    const barBox = await bar.boundingBox()
    const navBox = await page.locator('.pw-ws-nav').boundingBox()
    assert.ok(barBox.x + barBox.width <= 1440 - 90, 'feishu strip clears the window controls')
    assert.ok(navBox.x + navBox.width <= barBox.x, 'navigation and feishu strip do not overlap')
    assert.equal(await page.locator('.pw-ws-nav .pw-topbar').count(), 0)
  })

  await check('both overlays keep their place when the page has its own edit buttons', async () => {
    await page.evaluate(() => {
      const button = document.createElement('button')
      button.textContent = '编辑'
      button.style.cssText = 'position:fixed;right:120px;top:4px;height:28px;z-index:5'
      document.body.appendChild(button)
    })
    await page.waitForTimeout(50)
    assert.equal(await page.locator('.pw-ws-nav').boundingBox().then(box => Math.round(box.x)), 200)
    assert.equal(await page.locator('.pw-topbar').boundingBox().then(box => Math.round(box.x + box.width)), 1344)
  })

  await check('narrow windows collapse the row into a keyboard menu', async () => {
    await page.setViewportSize({ width: 646, height: 900 })
    await page.mouse.move(0, 0)
    const trigger = page.getByRole('button', { name: /导航/ })
    await trigger.waitFor()
    assert.equal(await page.locator('.pw-ws-nav-item').count(), 0)
    await trigger.click()
    assert.equal(await page.getByRole('menuitem').count(), 5)
    await page.getByRole('menuitem', { name: '报告', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'daily-report')
    assert.equal(await page.getByRole('menu').count(), 0)
    await trigger.click()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('menu').count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'pw-ws-nav-trigger')
  })

  for (const width of [1440, 1024, 800, 646, 497]) {
    await page.setViewportSize({ width, height: 900 })
    await page.mouse.move(0, 0)
    await page.waitForTimeout(80)
    await page.evaluate(() => document.activeElement?.blur())
    const barBox = await page.locator('.pw-topbar').boundingBox()
    const navBox = await page.locator('.pw-ws-nav').boundingBox()
    assert.ok(navBox.x + navBox.width <= barBox.x, `no overlap at ${width}`)
    await page.screenshot({ path: join(output, `workspace-nav-${width}.png`) })
    if (width <= 840) {
      assert.equal(await page.locator('.pw-ws-nav-item').count(), 0)
      await page.getByRole('button', { name: /导航/ }).click()
      await page.screenshot({ path: join(output, `workspace-nav-${width}-open.png`) })
      await page.keyboard.press('Escape')
    } else {
      assert.equal(await page.locator('.pw-ws-nav-item').count(), 5)
    }
  }

  const withoutFeishu = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const feishuErrors = await prepare(withoutFeishu)
  await withoutFeishu.goto(origin + '?skip=feishu')
  await withoutFeishu.getByRole('button', { name: '报告', exact: true }).waitFor()
  await check('without the feishu plugin the other four entries still register and open', async () => {
    assert.deepEqual(
      await withoutFeishu.locator('.pw-ws-nav-item').allTextContents(),
      ['归档', '报告', '会话', '自进化'],
    )
    await withoutFeishu.getByRole('button', { name: '报告', exact: true }).click()
    assert.equal(await withoutFeishu.evaluate(() => window.selected), 'daily-report')
    assert.equal(await withoutFeishu.locator('.pw-topbar').count(), 0)
    assert.deepEqual(feishuErrors, [])
  })

  const withoutNav = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const navErrors = await prepare(withoutNav)
  await withoutNav.goto(origin + '?skip=nav')
  await withoutNav.locator('.pw-topbar').waitFor()
  await check('without the navigation plugin the feishu strip still renders on its own', async () => {
    assert.equal(await withoutNav.locator('.pw-ws-nav').count(), 0)
    assert.equal(await withoutNav.getByText('飞书', { exact: true }).count(), 1)
    assert.deepEqual(navErrors, [])
  })

  const overflowPage = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const overflowErrors = await prepare(overflowPage)
  await overflowPage.addInitScript(() => {
    localStorage.setItem('feishu-lab:accounts', JSON.stringify({
      accounts: ['一号', '二号', '三号', '四号', '五号'].map(name => ({ name, active: name === '一号' })),
      active: '一号',
      at: new Date().toISOString(),
    }))
  })
  await overflowPage.goto(origin)
  await overflowPage.getByRole('button', { name: '报告', exact: true }).waitFor()
  await check('more than three accounts collapse into a +N entry', async () => {
    const bar = overflowPage.locator('.pw-topbar')
    assert.equal(await bar.getByRole('button', { name: /飞书账号/ }).count(), 3)
    assert.equal(await bar.getByRole('button', { name: '+2' }).count(), 1)
    const barBox = await bar.boundingBox()
    assert.ok(barBox.x + barBox.width <= 1440 - 90)
    assert.deepEqual(overflowErrors, [])
  })

  assert.deepEqual(errors, [], 'browser errors')
  console.log(`${checks} checks passed; screenshots: ${output}`)
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
