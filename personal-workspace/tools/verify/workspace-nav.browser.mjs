/** PDSH sidebar launcher and anchored flyout, rendered by the real client bundles.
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
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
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

const pageHtml = wide => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
html,body,#root{height:100%;margin:0}
body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#eef0f4;color:#6b7280}
.side{box-sizing:border-box;width:${wide ? '240px' : '44px'};height:100%;padding:12px;background:#fff;border-right:1px solid rgba(0,0,0,.08)}
.foot{position:absolute;bottom:64px;left:0;width:${wide ? '240px' : '44px'};padding:0 12px}
</style><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>
window.navEntries={};window.footer=null;window.selected=null;window.listeners=new Set();
window.panelInfo={activePanelId:null,getSnapshot(){return {activePanelId:window.panelInfo.activePanelId}}};
window.layout={panelInfo:window.panelInfo,selectPanel(id){window.selected=id;window.panelInfo.activePanelId=id}};
window.__ModuleLoader__={load(spec){spec.factory(()=>React).apply({layout:window.layout,slots:{
  inject(name,fn){fn()},
  register(slot,render){
    if(slot.name==='workspace.nav.entry')navEntries[slot.id]={options:slot};
    if(slot.name==='sidebar.footer.action')footer={options:slot,render};
    listeners.forEach(fn=>fn());
    return ()=>{};
  },
  entriesOfSlot(name){return name==='workspace.nav.entry'?Object.values(navEntries):[]},
  subscribe(name,fn){listeners.add(fn);return ()=>listeners.delete(fn)}
}})}};
</script>
<script src="/archive.js"></script><script src="/report.js"></script><script src="/evolution.js"></script><script src="/nav.js"></script>
<script>
function App(){
  const [tick,setTick]=React.useState(0);
  React.useEffect(()=>{const fn=()=>setTick(v=>v+1);window.listeners.add(fn);return ()=>window.listeners.delete(fn)},[]);
  return React.createElement(React.Fragment,null,
    React.createElement('aside',{className:'side'}),
    React.createElement('div',{className:'foot'},footer?footer.render({wide:${wide}}):null));
}
ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App));
</script></html>`

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(pageHtml(url.searchParams.get('wide') !== '0'))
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
const output = resolve(repoRoot, arg('--output', '.fixtures/workspace-nav'))
await mkdir(output, { recursive: true })
const origin = `http://127.0.0.1:${server.address().port}`
const collectErrors = page => {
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

const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
const errors = collectErrors(page)
try {
  await page.goto(origin)
  await page.getByRole('button', { name: 'PDSH', exact: true }).waitFor()

  await check('PDSH starts collapsed and contains four registered entries', async () => {
    assert.equal(await page.evaluate(() => Object.keys(window.navEntries).length), 4)
    assert.equal(await page.getByRole('button', { name: 'PDSH', exact: true }).getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('.pw-pdsh-item').count(), 0)
  })

  await check('wide sidebar opens a compact flyout above PDSH without moving the footer row', async () => {
    const trigger = page.getByRole('button', { name: 'PDSH', exact: true })
    const triggerBox = await trigger.boundingBox()
    const footerBox = await page.locator('.foot').boundingBox()
    await trigger.click()
    await page.locator('.pw-pdsh-flyout').waitFor()
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    assert.deepEqual(await page.locator('.pw-pdsh-item .pw-pdsh-title').allTextContents(), ['归档', '报告', '会话', '改进'])
    assert.deepEqual(await trigger.boundingBox(), triggerBox)
    assert.deepEqual(await page.locator('.foot').boundingBox(), footerBox)
    const flyoutBox = await page.locator('.pw-pdsh-flyout').boundingBox()
    assert.ok(Math.abs(flyoutBox.x - triggerBox.x) <= 1, 'flyout should align with the left edge of PDSH')
    assert.ok(Math.abs(flyoutBox.width - triggerBox.width) <= 1, 'flyout should match the PDSH width')
    assert.ok(Math.abs(flyoutBox.y + flyoutBox.height - triggerBox.y + 8) <= 2, 'flyout should open 8px above PDSH')
    const glyphs = await page.locator('.pw-pdsh-glyph').evaluateAll(nodes => nodes.map(node => node.innerHTML))
    assert.equal(glyphs.length, 4)
    assert.equal(new Set(glyphs).size, 4, 'each panel should have its own glyph')
    assert.equal(await page.evaluate(() => window.selected), null)
    await page.screenshot({ path: join(output, 'workspace-nav-expanded.png') })
  })

  await check('choosing an entry opens its panel, closes the flyout and marks the active entry', async () => {
    await page.getByRole('button', { name: '报告', exact: true }).click()
    assert.equal(await page.evaluate(() => window.selected), 'daily-report')
    assert.equal(await page.getByRole('button', { name: 'PDSH', exact: true }).getAttribute('aria-expanded'), 'false')
    const trigger = page.getByRole('button', { name: 'PDSH', exact: true })
    await trigger.focus()
    await page.keyboard.press('Enter')
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
    assert.equal(await page.getByRole('button', { name: '报告', exact: true }).getAttribute('aria-current'), 'page')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.pw-pdsh-flyout').count(), 0)
    assert.equal(await trigger.evaluate(node => document.activeElement === node), true)
  })

  await check('clicking outside dismisses the flyout', async () => {
    const trigger = page.getByRole('button', { name: 'PDSH', exact: true })
    await trigger.click()
    await page.locator('.pw-pdsh-flyout').waitFor()
    await page.locator('.side').click({ position: { x: 20, y: 20 } })
    await page.locator('.pw-pdsh-flyout').waitFor({ state: 'detached' })
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  })

  const rail = await browser.newPage({ viewport: { width: 900, height: 700 } })
  const railErrors = collectErrors(rail)
  await rail.goto(origin + '?wide=0')
  await check('collapsed sidebar opens the flyout beside the icon rail and still opens the chosen panel', async () => {
    assert.equal(await rail.locator('.pw-pdsh-rail').count(), 1)
    const trigger = rail.getByRole('button', { name: 'PDSH', exact: true })
    const triggerBox = await trigger.boundingBox()
    await trigger.click()
    assert.deepEqual(await rail.locator('.pw-pdsh-item .pw-pdsh-title').allTextContents(), ['归档', '报告', '会话', '改进'])
    assert.deepEqual(await trigger.boundingBox(), triggerBox)
    assert.ok((await rail.locator('.pw-pdsh-flyout').boundingBox()).x >= triggerBox.x + triggerBox.width - 1)
    await rail.getByRole('button', { name: '会话', exact: true }).click()
    assert.equal(await rail.evaluate(() => window.selected), 'session-sync')
    assert.equal(await rail.locator('.pw-pdsh-item').count(), 0)
    await trigger.click()
    assert.equal(await rail.getByRole('button', { name: '会话', exact: true }).getAttribute('aria-current'), 'page')
    assert.deepEqual(railErrors, [])
  })

  assert.deepEqual(errors, [], 'browser errors')
  console.log(`${checks} checks passed; screenshots: ${output}`)
} finally {
  await browser.close()
  await new Promise(resolve => server.close(resolve))
}
