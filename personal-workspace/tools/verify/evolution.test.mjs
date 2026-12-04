import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { apply } from '../../packages/plugin-evolution/index.js'
import { registerInteractionReview, reviewRange, reviewDigest } from '../../packages/plugin-daily-report/interaction-review.js'
import { collectWorkBuddyRange } from '../../packages/plugin-daily-report/sync-source.js'
import { collectCodexRange } from '../../packages/plugin-daily-report/codex-source.js'

async function fixture(t, register, existingRoot = null) {
  const dataRoot = existingRoot || await mkdtemp(join(tmpdir(), 'pdsh-evolution-test-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const routes = new Map()
  const ctx = {
    webServer: { register(def) { routes.set(def.path, def.handler); return () => {} } },
    effect(setup, name) { if (!name?.endsWith('.scheduler')) setup() },
  }
  await register(ctx, dataRoot)
  const request = async (url, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = body === undefined ? 'GET' : 'POST'
    req.url = url
    let code, result
    await routes.get(url.split('?')[0])(req, { writeHead(value) { code = value }, end(value) { result = JSON.parse(value) } })
    return { code, ...result }
  }
  return { dataRoot, request }
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg=='

function readCardMeta(text) {
  const start = '<!-- pdsh-evolution-card\n'
  const end = '\n-->'
  assert.ok(text.startsWith(start))
  const finish = text.indexOf(end, start.length)
  assert.ok(finish > start.length)
  return JSON.parse(text.slice(start.length, finish))
}

test('problem cards save text and screenshots in independent folders, then edit and remove', async t => {
  const f = await fixture(t, (ctx, dataRoot) => apply(ctx, { dataRoot }))
  const save = body => f.request('/evolution/item', { action: 'save', ...body })
  const saved = await Promise.all([
    save({ title: '批注栏布局', area: '报告', body: '短报告不显示滚动条' }),
    save({ title: '会话上传路径', area: '会话同步', body: '保留项目文件夹' }),
  ])
  assert.ok(saved.every(item => item.ok))
  let state = await f.request('/evolution/status')
  assert.equal(state.items.length, 2)
  assert.ok(state.issueRoot.endsWith('/evolution/issues'))

  const first = saved[0].item
  const edited = await save({
    id: first.id,
    title: '批注栏布局调整',
    area: '报告',
    body: '保持整体风格',
    images: [{ name: '短报告.png', mime: 'image/png', data: 'data:image/png;base64,' + PNG }],
  })
  assert.equal(edited.item.attachments.length, 1)
  assert.match(edited.item.attachments[0].url, /^\/evolution\/asset\?/)
  const cardText = await readFile(join(f.dataRoot, 'evolution/issues', first.id, 'card.md'), 'utf8')
  assert.ok(cardText.includes('# 批注栏布局调整'))
  assert.ok(cardText.includes('保持整体风格'))
  assert.ok(cardText.includes('![短报告.png](images/'))
  const card = readCardMeta(cardText)
  const imageBytes = await readFile(join(f.dataRoot, 'evolution/issues', first.id, 'images', card.attachments[0].file))
  assert.equal(imageBytes.length, Buffer.from(PNG, 'base64').length)
  await assert.rejects(readFile(join(f.dataRoot, 'evolution/issues', first.id, 'card.json')), /ENOENT/)

  state = await f.request('/evolution/status')
  assert.equal(state.items.find(item => item.id === first.id).attachments.length, 1)
  const exported = await f.request('/evolution/export', {})
  const text = await readFile(exported.path, 'utf8')
  assert.ok(text.includes('会话上传路径'))
  assert.ok(text.includes('批注栏布局调整'))
  assert.ok(text.includes(card.attachments[0].file))

  await f.request('/evolution/item', { action: 'remove', id: first.id })
  state = await f.request('/evolution/status')
  assert.deepEqual(state.items.map(item => item.title), ['会话上传路径'])
  await assert.rejects(readFile(join(f.dataRoot, 'evolution/issues', first.id, 'card.md')), /ENOENT/)
})

test('Markdown cards can be edited outside the panel without losing their metadata', async t => {
  const f = await fixture(t, (ctx, dataRoot) => apply(ctx, { dataRoot }))
  const saved = await f.request('/evolution/item', {
    action: 'save',
    title: '原始标题',
    area: '报告',
    body: '原始正文',
  })
  const path = join(f.dataRoot, 'evolution/issues', saved.item.id, 'card.md')
  const markdown = await readFile(path, 'utf8')
  await writeFile(path, markdown
    .replace('# 原始标题', '# 直接编辑后的标题')
    .replace('- 项目或板块：报告', '- 项目或板块：改进')
    .replace('原始正文', '直接编辑后的正文'))

  const state = await f.request('/evolution/status')
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].title, '直接编辑后的标题')
  assert.equal(state.items[0].area, '改进')
  assert.equal(state.items[0].body, '直接编辑后的正文')
  assert.equal(state.items[0].createdAt, saved.item.createdAt)
})

test('problem card storage is configurable and moves existing cards with the setting', async t => {
  const f = await fixture(t, (ctx, dataRoot) => apply(ctx, { dataRoot }))
  const saved = await f.request('/evolution/item', {
    action: 'save',
    title: '保存位置需要可修改',
    area: '改进',
    body: '修改后已有卡片不能丢',
  })
  assert.equal(saved.ok, true)
  const originalRoot = join(f.dataRoot, 'evolution/issues')
  const customRoot = join(f.dataRoot, 'shared/project-issues')
  assert.equal((await f.request('/evolution/status')).issueRoot, originalRoot)

  const moved = await f.request('/evolution/config', { issueRoot: customRoot })
  assert.equal(moved.ok, true)
  assert.equal(moved.issueRoot, customRoot)
  assert.equal(moved.items.length, 1)
  assert.equal(moved.items[0].title, '保存位置需要可修改')
  assert.ok((await readFile(join(customRoot, saved.item.id, 'card.md'), 'utf8')).includes('# 保存位置需要可修改'))
  await assert.rejects(readFile(join(originalRoot, saved.item.id, 'card.md')), /ENOENT/)

  const invalid = await f.request('/evolution/config', { issueRoot: 'relative/issues' })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /绝对路径/)
  assert.equal((await f.request('/evolution/status')).issueRoot, customRoot)

  const nested = await f.request('/evolution/config', { issueRoot: join(customRoot, 'nested') })
  assert.equal(nested.ok, false)
  assert.match(nested.error, /不能位于原目录内部/)
  assert.equal((await f.request('/evolution/status')).issueRoot, customRoot)
  assert.equal((await f.request('/evolution/status')).items.length, 1)

  const reset = await f.request('/evolution/config', { issueRoot: '' })
  assert.equal(reset.ok, true)
  assert.equal(reset.issueRoot, originalRoot)
  assert.equal(reset.items.length, 1)
  assert.ok((await readFile(join(originalRoot, saved.item.id, 'card.md'), 'utf8')).includes('# 保存位置需要可修改'))
})

test('legacy state is migrated into cards without overwriting corrupt storage', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'pdsh-evolution-migrate-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const statePath = join(dataRoot, 'evolution/state/items.json')
  await mkdir(join(dataRoot, 'evolution/state'), { recursive: true })
  await writeFile(statePath, JSON.stringify({
    items: [
      { id: 'legacy-1', title: '旧问题', body: '迁移正文', status: 'todo', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'legacy-2', title: '已移除', status: 'removed' },
    ],
  }))
  const f = await fixture(t, (ctx, root) => apply(ctx, { dataRoot: root }), dataRoot)
  const state = await f.request('/evolution/status')
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].title, '旧问题')
  assert.equal(state.items[0].migratedFrom, 'state/items.json')
  assert.ok((await readFile(join(dataRoot, 'evolution/issues/legacy-1/card.md'), 'utf8')).includes('迁移正文'))
  assert.deepEqual(await readdir(join(dataRoot, 'evolution/state')), ['items.migrated.json'])

  const brokenRoot = await mkdtemp(join(tmpdir(), 'pdsh-evolution-broken-'))
  t.after(() => rm(brokenRoot, { recursive: true, force: true }))
  const brokenPath = join(brokenRoot, 'evolution/state/items.json')
  await mkdir(join(brokenRoot, 'evolution/state'), { recursive: true })
  await writeFile(brokenPath, '{broken')
  const broken = await fixture(t, (ctx, root) => apply(ctx, { dataRoot: root }), brokenRoot)
  assert.equal((await broken.request('/evolution/status')).ok, true)
  assert.equal(await readFile(brokenRoot + '/evolution/state/items.json', 'utf8'), '{broken')
})

test('legacy JSON cards migrate to readable Markdown without losing their content', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'pdsh-evolution-card-migrate-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const folder = join(dataRoot, 'evolution/issues/legacy-json')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'card.json'), JSON.stringify({
    id: 'legacy-json',
    title: '旧版卡片',
    area: '改进',
    body: '继续保留正文',
    attachments: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
  }))
  const f = await fixture(t, (ctx, root) => apply(ctx, { dataRoot: root }), dataRoot)
  const state = await f.request('/evolution/status')
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].title, '旧版卡片')
  assert.equal(state.items[0].body, '继续保留正文')
  const markdown = await readFile(join(folder, 'card.md'), 'utf8')
  assert.ok(markdown.includes('# 旧版卡片'))
  assert.ok(markdown.includes('继续保留正文'))
  await assert.rejects(readFile(join(folder, 'card.json')), /ENOENT/)
})

test('review status never scans messages and every generation keeps a separate card', async t => {
  let scans = 0, modelFails = false
  const f = await fixture(t, (ctx, dataRoot) => registerInteractionReview({ ctx, dataRoot }, {
    loadSources: async () => ({ sources: ['configured'] }),
    collect: async () => {
      scans++
      return {
        sessions: [{ id: 's1', source: 'dsh', title: '讨论需求', turns: [{ requests: [{ text: '修改布局' }], results: [{ text: '请明确验收标准' }] }] }],
        report: { errors: [], unreadable: [] },
      }
    },
    model: async (system, text) => {
      assert.ok(system.includes('不是总结项目工作'))
      assert.ok(text.includes('用户：修改布局'))
      if (modelFails) throw new Error('model-offline')
      return { text: '## 可以改善的地方\n先说明验收标准' }
    },
  }))
  const base = '/report/interaction-review/'
  const before = await f.request(base + 'status')
  assert.equal(before.schedule.enabled, false)
  assert.equal(before.results.length, 0)
  assert.equal(scans, 0)
  const valid = await f.request(base + 'config', { cron: '0 21 * * 5', period: 'monthly', enabled: true })
  assert.equal(valid.schedule.cron, '0 21 * * 5')
  assert.equal(scans, 0)
  assert.equal((await f.request(base + 'config', { cron: 'invalid', enabled: false })).ok, false)
  assert.equal((await f.request(base + 'status')).schedule.enabled, true)

  const first = await f.request(base + 'generate', { period: 'weekly' })
  assert.equal(first.ok, true)
  assert.match(first.result.title, /^\d{4}年\d{1,2}月\d{1,2}日 – \d{1,2}月\d{1,2}日 周复盘$/)
  assert.match(first.result.text, /^# \d{4}年\d{1,2}月\d{1,2}日 – \d{1,2}月\d{1,2}日 AI 使用复盘\n/)
  const second = await f.request(base + 'generate', { period: 'weekly' })
  assert.equal(second.ok, true)
  const afterTwo = await f.request(base + 'status')
  assert.equal(afterTwo.results.length, 2)
  assert.notEqual(afterTwo.results[0].id, afterTwo.results[1].id)
  assert.ok(afterTwo.results.every(item => item.text.includes('先说明验收标准')))
  const reviewFiles = (await readdir(join(f.dataRoot, 'evolution/reviews'))).filter(file => !file.endsWith('.tmp'))
  assert.equal(reviewFiles.filter(file => file.endsWith('.md')).length, 2)
  assert.equal(reviewFiles.filter(file => file.endsWith('.json') && file !== 'config.json').length, 2)

  modelFails = true
  const failed = await f.request(base + 'generate', { period: 'weekly' })
  assert.equal(failed.ok, false)
  const afterFailure = await f.request(base + 'status')
  assert.equal(afterFailure.results.length, 2)
  assert.equal(afterFailure.lastError, 'model-offline')
  assert.equal(scans, 3)
})

test('review cards can be removed without affecting other cards', async t => {
  const f = await fixture(t, (ctx, dataRoot) => registerInteractionReview({ ctx, dataRoot }, {
    loadSources: async () => ({}),
    collect: async () => ({
      sessions: [{ id: 's1', title: '讨论布局', turns: [{ requests: [{ text: '调整布局' }], results: [{ text: '已调整' }] }] }],
      report: { errors: [], unreadable: [] },
    }),
    model: async () => ({ text: '## 本次协作概况\n调整布局' }),
  }))
  const base = '/report/interaction-review/'
  const first = await f.request(base + 'generate', { period: 'weekly' })
  const second = await f.request(base + 'generate', { period: 'weekly' })
  const root = join(f.dataRoot, 'evolution/reviews')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.ok((await readdir(root)).includes(first.result.textFile))

  assert.equal((await f.request(base + 'remove', { id: '../config' })).ok, false)
  const removed = await f.request(base + 'remove', { id: first.result.id })
  assert.equal(removed.ok, true, removed.error)
  const state = await f.request(base + 'status')
  assert.equal(state.results.length, 1)
  assert.equal(state.total, 1)
  assert.equal(state.results[0].id, second.result.id)
  assert.ok((await readdir(root)).includes(second.result.textFile))
  await assert.rejects(readFile(join(root, first.result.textFile)), /ENOENT/)
  await assert.rejects(readFile(join(root, first.result.id + '.json')), /ENOENT/)
})

test('legacy single review result becomes a history card without rescanning', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'pdsh-review-migrate-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const root = join(dataRoot, 'evolution/reviews')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, '2026-11-14_周复盘.md'), '# 旧复盘\n\n保留这条记录\n')
  await writeFile(join(root, 'config.json'), JSON.stringify({
    enabled: false,
    cron: '0 20 * * 0',
    period: 'weekly',
    results: {
      weekly: {
        file: '2026-11-14_周复盘.md',
        period: 'weekly',
        generatedAt: '2026-11-14T15:28:44.240Z',
        trigger: 'manual',
        range: { start: Date.parse('2026-11-07T00:00:00Z'), end: Date.parse('2026-11-14T00:00:00Z') },
        sessions: 2,
        turns: 3,
      },
    },
  }))
  let scans = 0
  const f = await fixture(t, (ctx, dataRootValue) => registerInteractionReview({ ctx, dataRoot: dataRootValue }, {
    loadSources: async () => ({}),
    collect: async () => { scans++; return { sessions: [], report: { errors: [], unreadable: [] } } },
    model: async () => ({ text: 'unused' }),
  }), dataRoot)
  const state = await f.request('/report/interaction-review/status')
  assert.equal(state.results.length, 1)
  assert.equal(state.results[0].text, '# 旧复盘\n\n保留这条记录\n')
  assert.equal(scans, 0)
  const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
  assert.equal(Object.hasOwn(config, 'results'), false)
  assert.ok((await readdir(root)).includes('2026-11-14_周复盘.json'))
})

test('review storage location is editable and moves existing cards without losing history', async t => {
  const f = await fixture(t, (ctx, dataRoot) => registerInteractionReview({ ctx, dataRoot }, {
    loadSources: async () => ({}),
    collect: async () => ({
      sessions: [{ id: 's1', title: '讨论布局', turns: [{ requests: [{ text: '紧凑一点' }], results: [{ text: '调整间距' }] }] }],
      report: { errors: [], unreadable: [] },
    }),
    model: async () => ({ text: '## 可以改善的地方\n先说明验收标准' }),
  }))
  const base = '/report/interaction-review/'
  const defaultRoot = join(f.dataRoot, 'evolution/reviews')
  const customRoot = join(f.dataRoot, 'shared/review-cards')
  const initial = await f.request(base + 'status')
  assert.equal(initial.reviewRoot, defaultRoot)

  assert.equal((await f.request(base + 'generate', { period: 'weekly' })).ok, true)
  const moved = await f.request(base + 'config', { reviewsRoot: customRoot })
  assert.equal(moved.ok, true)
  assert.equal(moved.reviewRoot, customRoot)
  assert.equal(moved.results.length, 1)
  assert.match(moved.results[0].text, /先说明验收标准/)
  assert.equal((await readdir(defaultRoot)).filter(name => name.endsWith('.md')).length, 0)
  assert.ok((await readdir(customRoot)).some(name => name.endsWith('.md')))
  assert.ok((await readdir(customRoot)).some(name => name.endsWith('.json') && name !== 'config.json'))
  assert.equal(JSON.parse(await readFile(join(defaultRoot, 'config.json'), 'utf8')).reviewsRoot, customRoot)

  assert.equal((await f.request(base + 'generate', { period: 'weekly' })).ok, true)
  assert.equal((await f.request(base + 'status')).results.length, 2)
  assert.equal((await readdir(defaultRoot)).filter(name => name.endsWith('.json') && name !== 'config.json').length, 0)

  const invalid = await f.request(base + 'config', { reviewsRoot: 'relative/reviews' })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /绝对路径/)
  assert.equal((await f.request(base + 'status')).reviewRoot, customRoot)
  assert.equal((await f.request(base + 'status')).results.length, 2)

  const conflictRoot = join(f.dataRoot, 'shared/review-conflict')
  await mkdir(conflictRoot, { recursive: true })
  const current = await f.request(base + 'status')
  await writeFile(join(conflictRoot, current.results[0].id + '.json'), '{}')
  const conflict = await f.request(base + 'config', { reviewsRoot: conflictRoot })
  assert.equal(conflict.ok, false)
  assert.match(conflict.error, /同名复盘文件/)
  assert.equal((await f.request(base + 'status')).reviewRoot, customRoot)
  assert.equal((await f.request(base + 'status')).results.length, 2)

  const reset = await f.request(base + 'config', { reviewsRoot: '' })
  assert.equal(reset.ok, true)
  assert.equal(reset.reviewRoot, defaultRoot)
  assert.equal(reset.results.length, 2)
  assert.ok((await readdir(defaultRoot)).some(name => name.endsWith('.md')))
})

test('review ranges and bounded excerpts report sampling without inventing coverage', () => {
  const now = Date.parse('2026-11-14T20:00:00+08:00')
  assert.equal(reviewRange('weekly', now).start, now - 7 * 86_400_000)
  assert.equal(reviewRange('monthly', now).start, now - 30 * 86_400_000)
  assert.throws(() => reviewRange('daily', now))
  const sessions = Array.from({ length: 205 }, (_, id) => ({ id, turns: [{ requests: [{ text: '问题'.repeat(10000) }] }] }))
  const digest = reviewDigest(sessions)
  assert.equal(digest.sessions, 200)
  assert.equal(digest.sampled, true)
  assert.ok(digest.text.length < 50000)
})

test('review collection includes configured sources outside report project scopes without pulling Git', async () => {
  const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
  const start = source.indexOf('async function collectSessions(')
  const code = source.slice(start, source.indexOf('\n}', start) + 2)
  let pulls = 0
  const turn = { requests: [{ text: '讨论如何表达需求' }], results: [], errors: [] }
  const collect = runInNewContext(code + '\ncollectSessions', {
    baseName: value => value.split('/').at(-1), projectKeyOfName: value => value.trim().toLowerCase(),
    matchProject: () => ({ matched: false }),
    collectCodexRange: async () => ({ sessions: [{ id: 'c1', source: 'codex', cwd: '/unconfigured-project', turns: [turn] }], files: 1 }),
    collectClaudeRange: async () => ({ sessions: [] }),
    collectArchiveRange: async () => ({ sessions: [{ id: 'a1', source: 'codex', cwd: '/remote-project', events: [] }, { id: 'child', source: 'dsh', cwd: '/remote-project', events: [] }], projects: [], errors: [], devices: [] }),
    archiveRootOf: async path => path, existsSync: () => true, join,
    refreshArchive: async () => { pulls++ },
    mergeContinuations: turns => turns, buildDshTurns: () => [turn], titleOf: () => '讨论需求',
    sessionEntry: (session, turns) => ({ ...session, source: session.source || 'dsh', turns }),
    mergeSessionEntries: sessions => sessions,
  })
  const ctx = { sessionQuery: {
    listSessions: async () => [{ header: { id: 'd1', cwd: '/outside-report-scope' } }, { header: { id: 'child', cwd: '/remote-project', origin: 'subagent', delegationDepth: 1 } }],
    readSession: async () => ({ events: [{ time: 5 }] }),
  } }
  const cfg = { sources: [{ kind: 'sync', enabled: true, path: '/sync' }, { kind: 'dsh', enabled: true }, { kind: 'codex', enabled: true, path: '/codex' }], projects: [], projectRoots: {}, maxSessions: 200 }
  const out = await collect(ctx, cfg, { start: 0, end: 10 }, 'work', { allProjects: true })
  assert.equal(out.sessions.length, 3)
  assert.equal(pulls, 0)
  assert.equal(out.report.excluded, 0)
})

test('review adapters exclude WorkBuddy and Codex agent tasks while retaining report compatibility', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pdsh-review-agents-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'workbuddy/subagents'), { recursive: true })
  const row = JSON.stringify({ role: 'user', content: '只写三个文件', timestamp: 5, sessionId: 's1' }) + '\n'
  await writeFile(join(root, 'workbuddy/user.jsonl'), row)
  await writeFile(join(root, 'workbuddy/subagents/agent.jsonl'), row)
  assert.equal((await collectWorkBuddyRange(join(root, 'workbuddy'), 0, 10000)).sessions.length, 2)
  assert.equal((await collectWorkBuddyRange(join(root, 'workbuddy'), 0, 10000, { humanOnly: true })).sessions.length, 1)
  await mkdir(join(root, 'codex'))
  const now = '2026-11-14T00:00:00Z'
  for (const [id, source] of [['user', 'cli'], ['agent', { subagent: { thread_spawn: {} } }]]) {
    const rows = [
      { type: 'session_meta', timestamp: now, payload: { id, cwd: '/project', source } },
      { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修改布局' }] } },
    ]
    await writeFile(join(root, 'codex', id + '.jsonl'), rows.map(item => JSON.stringify(item)).join('\n') + '\n')
  }
  const opts = { root: join(root, 'codex'), start: Date.parse(now) - 1, end: Date.parse(now) + 1 }
  assert.equal((await collectCodexRange(opts)).sessions.length, 2)
  assert.equal((await collectCodexRange({ ...opts, humanOnly: true })).sessions.length, 1)
})

test('review scheduler honors configured cron and does not replay an already consumed minute', async t => {
  let tick, scans = 0
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval, realNow = Date.now
  let now = Date.parse('2026-11-14T20:59:00+08:00')
  globalThis.setInterval = callback => { tick = callback; return 1 }
  globalThis.clearInterval = () => {}
  Date.now = () => now
  t.after(() => { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; Date.now = realNow })
  const f = await fixture(t, (ctx, dataRoot) => {
    ctx.effect = setup => setup()
    registerInteractionReview({ ctx, dataRoot }, {
      loadSources: async () => ({}),
      collect: async () => { scans++; return { sessions: [], report: { errors: [], unreadable: [] } } },
      model: async () => ({ text: '没有需要改善的地方' }),
    })
  })
  await f.request('/report/interaction-review/config', { enabled: true, cron: '0 21 * * *', period: 'weekly' })
  await tick()
  assert.equal(scans, 0)
  now += 60000
  await tick()
  await tick()
  assert.equal(scans, 1)
  const first = (await f.request('/report/interaction-review/status')).results[0]
  assert.equal(first.period, 'interval')
  assert.equal(first.range.start, now - 7 * 86_400_000)
  now += 86_400_000
  await tick()
  await tick()
  assert.equal(scans, 2)
  const results = (await f.request('/report/interaction-review/status')).results
  assert.equal(results.length, 2)
  assert.equal(results[0].range.start, Date.parse(first.generatedAt))
  assert.equal(results[0].range.end, now)
})
