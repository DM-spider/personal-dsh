import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, writeFile, rm, copyFile } from 'node:fs/promises'
import { join, resolve, basename, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { createRuntime, runOnce, validateConfig, apply } from '../../packages/plugin-archive/session-sync/index.js'
import { collectSources, detectSourceKind, DAY, projectOf } from '../../packages/plugin-archive/session-sync/sources.js'
import { atomic, readArchive, saveArchive } from '../../packages/plugin-archive/session-sync/archive-store.js'
import { git, withRepoLock } from '../../packages/plugin-archive/session-sync/git-store.js'
import { collectArchiveRange, collectWorkBuddyRange, mergeSessionEntries } from '../../packages/plugin-daily-report/sync-source.js'
import { collectCodexRange } from '../../packages/plugin-daily-report/codex-source.js'
import { apply as applyArchive } from '../../packages/plugin-archive/index.js'
import { parseCron, cronMatches, nextCronAt } from '../../packages/plugin-archive/cron.js'

const fixtures = resolve('.fixtures/session-sync-tests')
async function scratch(fn) {
  await mkdir(fixtures, { recursive: true })
  const dir = await mkdtemp(join(fixtures, 'case-'))
  try { return await fn(dir) } finally {
    assert.ok(resolve(dir).startsWith(fixtures + sep) && basename(dir).startsWith('case-'))
    await rm(dir, { recursive: true, force: true })
  }
}
const jsonl = rows => rows.map(x => JSON.stringify(x)).join('\n') + '\n'
const stamp = at => new Date(at).toISOString()
async function configure(rt, config) { await atomic(join(rt.stateRoot, 'config.json'), JSON.stringify(validateConfig(config))) }
async function repositories(dir) {
  await git(dir, ['init', '--bare', '--initial-branch=main', join(dir, 'remote.git')])
  const a = join(dir, 'a'), b = join(dir, 'b'), c = join(dir, 'c')
  await git(dir, ['-c', 'core.autocrlf=false', 'clone', join(dir, 'remote.git'), a])
  for (const root of [a]) {
    await git(root, ['config', 'user.name', 'Session Test']); await git(root, ['config', 'user.email', 'session-test@example.invalid']); await git(root, ['config', 'core.autocrlf', 'false'])
  }
  await writeFile(join(a, 'README.md'), 'Session archive test\n')
  await git(a, ['add', 'README.md']); await git(a, ['commit', '-m', 'init']); await git(a, ['push', '-u', 'origin', 'main'])
  for (const root of [b, c]) {
    await git(dir, ['-c', 'core.autocrlf=false', 'clone', join(dir, 'remote.git'), root])
    await git(root, ['config', 'user.name', 'Session Test']); await git(root, ['config', 'user.email', 'session-test@example.invalid']); await git(root, ['config', 'core.autocrlf', 'false'])
  }
  return { a, b, c }
}
async function codexFixture(dir, now, id = 'codex-one') {
  const root = join(dir, 'codex'), file = join(root, '2020', '01', '01', id + '.jsonl')
  await mkdir(join(root, '2020', '01', '01'), { recursive: true })
  const rows = [
    { type: 'session_meta', timestamp: stamp(now - 200 * DAY), payload: { id, cwd: 'D:\\WorkingSet\\项目甲' } },
    { type: 'response_item', ordinal: 1, timestamp: stamp(now - 8 * DAY), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'too old' }] } },
    { type: 'response_item', ordinal: 2, timestamp: stamp(now - 7 * DAY), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'boundary' }] } },
    { type: 'response_item', ordinal: 3, timestamp: stamp(now - 10000), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '完成项目甲功能' }] } },
    { type: 'response_item', ordinal: 4, timestamp: stamp(now - 9000), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '结果'.repeat(600) }] } },
  ]
  await writeFile(file, jsonl(rows) + '{"unfinished":')
  return { root, file, rows }
}

test('all four sources preserve text and project identity, include an old session with recent messages, and skip incomplete tail', () => scratch(async dir => {
  const now = Date.now(), codex = await codexFixture(dir, now)
  const claude = join(dir, 'claude'), buddy = join(dir, 'buddy')
  for (const root of [claude, buddy]) await mkdir(join(root, 'project'), { recursive: true })
  await writeFile(join(claude, 'project', 'c.jsonl'), jsonl([
    { type: 'user', uuid: 'c1', sessionId: 'claude-one', cwd: 'D:\\WorkingSet\\项目甲', timestamp: stamp(now - 5000), message: { content: [{ type: 'text', text: 'Claude request' }] } },
    { type: 'assistant', uuid: 'c2', timestamp: stamp(now - 4000), message: { content: [{ type: 'tool_use', name: 'Write', id: 'call', input: { file_path: 'out.txt', content: 'abc' } }] } },
  ]))
  await writeFile(join(buddy, 'project', 'w.jsonl'), jsonl([
    { type: 'message', id: 'w1', role: 'user', sessionId: 'workbuddy-one', cwd: 'D:\\WorkingSet\\项目甲', timestamp: now - 3000, content: [{ type: 'input_text', text: 'WorkBuddy request' }] },
  ]))
  const query = { listSessions: async () => [{ header: { id: 'dsh-one', cwd: 'D:\\WorkingSet\\项目甲' } }], readSession: async () => ({ events: [{ seq: 1, type: 'user/message', time: now - 2000, data: { content: [{ type: 'text', text: 'DSH request' }] } }] }) }
  const collected = await collectSources({ projectRoot: 'D:\\WorkingSet', sources: [{ kind: 'codex', path: codex.root, enabled: true }, { kind: 'claude', path: claude, enabled: true }, { kind: 'workbuddy', path: buddy, enabled: true }, { kind: 'dsh', enabled: true }] }, query, now)
  assert.equal(collected.errors.length, 0)
  assert.equal(collected.sessions.length, 4)
  assert.equal(new Set(collected.sessions.map(x => x.project.key)).size, 1)
  const events = collected.sessions.find(x => x.source === 'codex').events
  assert.ok(!JSON.stringify(events).includes('too old'))
  assert.ok(JSON.stringify(events).includes('boundary'))
  assert.equal(events.find(x => x.type === 'assistant/message').data.message.content.length, 1200)
  assert.equal(projectOf('D:\\WorkingSetElse\\X', 'D:\\WorkingSet'), null)
  assert.equal(projectOf('D:\\WorkingSet\\..\\Other', 'D:\\WorkingSet'), null)
  // 采集范围可配置：1 天窗口不再包含 7 天前那条边界消息。
  const narrow = await collectSources({ projectRoot: 'D:\\WorkingSet', windowDays: 1, sources: [{ kind: 'codex', path: codex.root, enabled: true }] }, query, now)
  assert.equal(narrow.errors.length, 0)
  assert.equal(narrow.start, now - DAY)
  assert.ok(!JSON.stringify(narrow.sessions).includes('boundary'))
  const output = join(dir, 'output'); await mkdir(output)
  const first = await saveArchive(output, 'pc-a', collected, now)
  const second = await saveArchive(output, 'pc-a', collected, now + 1000)
  assert.ok(first.messages > 0); assert.equal(second.changed.length, 0)
  assert.equal((await readArchive(output, now - 30 * DAY, now + 1)).sessions.length, 4)
  assert.equal((await collectArchiveRange(output, now - 30 * DAY, now + 1)).sessions.length, 4)
  assert.equal((await collectWorkBuddyRange(buddy, now - DAY, now + 1)).sessions.length, 1)
  assert.equal((await collectCodexRange({ root: codex.root, start: now - DAY, end: now + 1 })).sessions.length, 1, 'Native reports must also discover recent messages in an old rollout')
}))

test('two uploaders share one project; collector only fetches; rerun creates no commit; failure is retryable', () => scratch(async dir => {
  const { a, b, c } = await repositories(dir), now = Date.now()
  const inputA = await codexFixture(join(dir, 'input-a'), now, 'session-a')
  const inputB = await codexFixture(join(dir, 'input-b'), now, 'session-b')
  const rtA = createRuntime({}, join(dir, 'state-a')), rtB = createRuntime({}, join(dir, 'state-b')), rtC = createRuntime({}, join(dir, 'state-c'))
  for (const [rt, repository, input, deviceId] of [[rtA, a, inputA, 'pc-a'], [rtB, b, inputB, 'pc-b']]) await configure(rt, { role: 'uploader', repository, deviceId, sources: [{ kind: 'codex', path: input.root, enabled: true }] })
  await configure(rtC, { role: 'collector', repository: c, deviceId: 'pc-c', sources: [] })
  const results = await Promise.all([runOnce(rtA), runOnce(rtB)])
  for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
  const remoteBefore = await git(dir, ['--git-dir=' + join(dir, 'remote.git'), 'rev-parse', 'main'])
  const collected = await runOnce(rtC)
  assert.equal(collected.ok, true, JSON.stringify(collected))
  assert.equal(collected.devices.length, 2)
  assert.equal(await git(dir, ['--git-dir=' + join(dir, 'remote.git'), 'rev-parse', 'main']), remoteBefore)
  assert.equal(await git(c, ['status', '--porcelain']), '')
  const archive = await readArchive(c, now - DAY, now + 1)
  assert.equal(archive.sessions.length, 2)
  assert.equal(new Set(archive.sessions.map(x => x.projectPath)).size, 1)
  const count = await git(a, ['rev-list', '--count', 'HEAD'])
  assert.equal((await runOnce(rtA)).ok, true)
  assert.ok(Number(await git(a, ['rev-list', '--count', 'HEAD'])) >= Number(count))
  const countAfterPull = await git(a, ['rev-list', '--count', 'HEAD'])
  assert.equal((await runOnce(rtA)).ok, true)
  assert.equal(await git(a, ['rev-list', '--count', 'HEAD']), countAfterPull)
  await withRepoLock(c, async () => assert.equal((await runOnce(rtC)).ok, false))
  await writeFile(join(c, 'unrelated.txt'), 'do not stage me')
  assert.equal((await runOnce(rtC)).ok, false)
  assert.ok((await readFile(join(c, 'unrelated.txt'), 'utf8')).includes('do not'))
  await rm(join(c, 'unrelated.txt'))
  // Broken remote leaves data intact and succeeds once restored.
  const remote = await git(c, ['remote', 'get-url', 'origin'])
  await git(c, ['remote', 'set-url', 'origin', join(dir, 'missing.git')])
  assert.equal((await runOnce(rtC)).ok, false)
  assert.equal((await readArchive(c, now - DAY, now + 1)).sessions.length, 2)
  await git(c, ['remote', 'set-url', 'origin', remote])
  assert.equal((await runOnce(rtC)).ok, true)
  // Uploader captures locally before fetch, then delivers that queue even if the source disappears.
  await git(a, ['remote', 'set-url', 'origin', join(dir, 'missing.git')])
  await writeFile(inputA.file, jsonl([...inputA.rows, { type: 'response_item', ordinal: 10, timestamp: stamp(Date.now() - 100), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'offline captured request' }] } }]))
  assert.equal((await runOnce(rtA)).ok, false)
  assert.ok((await readFile(join(rtA.stateRoot, 'pending.json'), 'utf8')).includes('offline captured request'))
  await rm(inputA.file)
  await git(a, ['remote', 'set-url', 'origin', remote])
  assert.equal((await runOnce(rtA)).ok, true)
  assert.equal((await runOnce(rtC)).ok, true)
  assert.ok(JSON.stringify(await readArchive(c, now - DAY, Date.now() + 1)).includes('offline captured request'))
  // Switch a former uploader to collection mode without creating a new remote commit.
  await configure(rtA, { role: 'collector', repository: a, deviceId: 'pc-a', sources: [] })
  const beforeSwitch = await git(a, ['rev-parse', 'HEAD'])
  assert.equal((await runOnce(rtA)).ok, true)
  assert.equal(await git(a, ['rev-parse', 'HEAD']), beforeSwitch)
}))

test('report reads Git archive, preserves work/study project selection and deduplicates local DSH events', () => scratch(async dir => {
  const { a, c } = await repositories(dir), now = Date.now()
  const header = { id: 'same-session', cwd: 'D:\\WorkingSet\\项目甲' }
  const events = [
    { seq: 1, type: 'turn/start', time: now - 6000, data: {} },
    { seq: 2, type: 'user/message', time: now - 5000, data: { content: [{ type: 'text', text: '实现项目甲功能' }] } },
    { seq: 3, type: 'assistant/message', time: now - 4000, data: { message: { content: [{ type: 'text', text: '已完成' }] } } },
    { seq: 4, type: 'turn/end', time: now - 3000, data: { reason: { kind: 'completed' } } },
  ]
  const query = { listSessions: async () => [{ header }], readSession: async () => ({ events }) }
  const uploader = createRuntime({ sessionQuery: query }, join(dir, 'state'))
  await configure(uploader, { role: 'uploader', repository: a, deviceId: 'pc-a', sources: [{ kind: 'dsh', enabled: true }] })
  assert.equal((await runOnce(uploader)).ok, true)
  const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
  const reportDir = join(dir, 'report-plugin'); await mkdir(join(reportDir, '.report'), { recursive: true })
  for (const file of ['index.js', 'package.json', 'project-scope.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'sync-source.js', 'sync-git.js']) await copyFile(join(source, file), join(reportDir, file))
  await writeFile(join(reportDir, '.report', 'config.json'), JSON.stringify({
    sources: [{ kind: 'dsh', enabled: true }, { kind: 'sync', path: c, enabled: true }], outputs: [join(dir, 'reports')],
    projects: [{ name: '项目甲', path: header.cwd, scope: 'work' }, { name: '项目乙', path: 'D:\\WorkingSet\\项目乙', scope: 'study' }], migrated: true, scopesMigrated: true,
  }))
  const { apply: reportApply } = await import(pathToFileURL(join(reportDir, 'index.js')).href)
  const routes = new Map()
  reportApply({ sessionQuery: query, webServer: { register: d => { routes.set(d.path, d.handler); return () => {} } }, effect: (setup, name) => { if (name !== 'daily-report.scheduler') setup() } }, { root: join(dir, 'reports'), dataRoot: join(dir, 'data') })
  const invoke = async scope => {
    const req = Readable.from([Buffer.from(JSON.stringify({ scope, period: 'daily' }))]); req.method = 'POST'
    let result
    await routes.get('/report/generate')(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
    return result
  }
  const work = await invoke('work')
  assert.equal(work.ok, true, JSON.stringify(work))
  assert.equal(work.meta.stats.sessions, 1)
  assert.equal(work.meta.stats.turns, 1)
  assert.equal(work.meta.stats.completed, 1)
  assert.equal(work.meta.syncDevices.length, 1)
  assert.equal(work.meta.sourceErrors.length, 0)
  query.listSessions = async () => []
  const remoteOnly = await invoke('work')
  assert.equal(remoteOnly.meta.stats.sessions, 1, JSON.stringify(remoteOnly))
  assert.equal(remoteOnly.meta.stats.completed, 1)
  assert.equal((await invoke('study')).meta.stats.sessions, 0)
}))

test('shared Git transport core matches and report deduplication preserves repeated tool calls', async () => {
  const source = fileURLToPath(new URL('../../packages/plugin-archive/session-sync/git-store.js', import.meta.url))
  const copy = fileURLToPath(new URL('../../packages/plugin-daily-report/sync-git.js', import.meta.url))
  // Packages expose different helpers; only the shared transport implementation must match.
  const transport = text => text.replace(/\r\n/g, '\n').replace(/^export /gm, '').split('\nasync function refreshArchive(')[0].trim()
  assert.equal(transport(await readFile(source, 'utf8')), transport(await readFile(copy, 'utf8')))
  const entry = { id: 'dsh-one', source: 'dsh', cwd: 'D:\\WorkingSet\\A', turns: [{ startedAt: 10, endedAt: null, endKind: null, requests: [{ at: 10, text: 'request' }], actions: [{ name: 'read', args: { path: 'a' }, seq: 1 }, { name: 'read', args: { path: 'a' }, seq: 2 }], results: [], errors: [] }] }
  const merged = mergeSessionEntries([entry, structuredClone(entry)], (session, turns) => ({ ...session, turns }))
  assert.equal(merged.length, 1)
  assert.equal(merged[0].turns.length, 1)
  assert.equal(merged[0].turns[0].actions.length, 2)
})

test('config validation rejects overlapping paths and invalid settings; real routes persist role and schedule', () => scratch(async dir => {
  assert.throws(() => validateConfig({ deviceId: '../pc' }))
  // 中文主机名生成默认设备标识时也必须落在 ASCII 白名单里。
  assert.match(validateConfig({}).deviceId, /^[a-z0-9][a-z0-9_-]{0,63}$/)
  assert.equal(validateConfig({}).windowDays, 7)
  assert.equal(validateConfig({ windowDays: 14 }).windowDays, 14)
  assert.throws(() => validateConfig({ windowDays: 0 }))
  assert.throws(() => validateConfig({ windowDays: 400 }))
  assert.throws(() => validateConfig({ windowDays: 1.5 }))
  assert.throws(() => validateConfig({ cron: '1/2/3 * * * *' }))
  assert.equal(validateConfig({ intervalMinutes: 15 }).cron, '*/15 * * * *')
  assert.throws(() => validateConfig({ repository: dir, sources: [{ kind: 'codex', path: join(dir, 'input'), enabled: true }] }))
  const routes = new Map()
  apply({ sessionQuery: {}, effect: (fn, name) => { if (name !== 'session-sync.scheduler') fn() }, webServer: { register: d => { routes.set(d.path, d.handler); return () => {} } } }, { stateRoot: join(dir, 'state') })
  const req = Readable.from([Buffer.from(JSON.stringify({ role: 'uploader', deviceId: 'pc-test', enabled: true, repository: join(dir, 'repo'), cron: '*/15 * * * *', sources: [] }))]); req.method = 'POST'
  let result
  await routes.get('/session-sync/config')(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
  assert.equal(result.ok, true)
  assert.equal(result.config.role, 'uploader'); assert.equal(result.config.cron, '*/15 * * * *')
}))

test('document and session entries register their own routes without changing bundle lifecycle', () => scratch(async dir => {
  const routes = new Map()
  const ctx = { sessionQuery: {}, effect: (fn, name) => { if (!name.endsWith('.scheduler')) fn() }, webServer: { register: definition => { routes.set(definition.path, definition.handler); return () => {} } } }
  applyArchive(ctx, { root: join(dir, 'documents') })
  assert.equal(routes.has('/session-sync/config'), false)
  apply(ctx, { stateRoot: join(dir, 'sync-state') })
  for (const path of ['/archive/status', '/archive/run', '/archive/config', '/session-sync/status', '/session-sync/config', '/session-sync/run']) assert.equal(typeof routes.get(path), 'function', path)
  const req = Readable.from([]); req.method = 'GET'
  let result
  await routes.get('/session-sync/config')(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
  assert.equal(result.ok, true)
  assert.equal(result.config.enabled, false)
}))

test('archive and session share strict cron parsing and Shanghai scheduling', () => {
  const at = value => Date.parse(value)
  assert.equal(parseCron('1/2/3 * * * *'), null)
  assert.equal(parseCron('1-2-3 * * * *'), null)
  assert.equal(cronMatches(parseCron('30 19 * * *'), at('2026-11-01T11:30:00Z')), true)
  assert.equal(nextCronAt('30 19 * * *', at('2026-11-01T11:30:00Z')), at('2026-11-02T11:30:00Z'))
})

test('path-only sources identify custom folders and persist inferred Agent types', () => scratch(async dir => {
  const input = join(dir, 'custom-chats')
  await mkdir(input)
  await writeFile(join(input, 'messages.jsonl'), jsonl([{ type: 'message', role: 'user', timestamp: stamp(Date.now()), content: [] }]))
  assert.equal(await detectSourceKind(input), 'workbuddy')
  await writeFile(join(input, 'messages.jsonl'), jsonl([{ type: 'user', message: { role: 'user', content: 'test' } }]))
  assert.equal(await detectSourceKind(input), 'claude')
  await writeFile(join(input, 'messages.jsonl'), jsonl([{ type: 'session_meta', payload: { id: 'test' } }]))
  assert.equal(await detectSourceKind(input), 'codex')
  const routes = new Map()
  const stateRoot = join(dir, 'state')
  apply({ sessionQuery: {}, effect: (fn, name) => { if (!name.endsWith('.scheduler')) fn() }, webServer: { register: d => { routes.set(d.path, d.handler); return () => {} } } }, { stateRoot })
  const req = Readable.from([Buffer.from(JSON.stringify({ sources: [{ path: input }] }))]); req.method = 'POST'
  let result
  await routes.get('/session-sync/config')(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
  assert.equal(result.ok, true)
  assert.equal(result.config.sources[0].kind, 'codex')
  assert.equal(result.config.sources[0].enabled, true)
  const migrated = validateConfig({ sources: [{ kind: 'codex', path: input, enabled: false }, { kind: 'dsh', path: '' }] })
  assert.deepEqual(migrated.sources, [{ kind: 'dsh', path: '', enabled: true }])
  await writeFile(join(input, 'messages.jsonl'), jsonl([{ type: 'unknown' }]))
  await assert.rejects(() => detectSourceKind(input), /无法识别会话目录/)
}))
