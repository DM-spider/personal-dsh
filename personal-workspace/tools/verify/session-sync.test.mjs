import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, writeFile, rm, copyFile } from 'node:fs/promises'
import { join, resolve, basename, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { createRuntime, runOnce, validateConfig, apply } from '../../packages/plugin-archive/session-sync/index.js'
import { collectSources, detectSourceKind, DAY, projectOf, createSessionProjectResolver } from '../../packages/plugin-archive/session-sync/sources.js'
import { atomic, readArchive, saveArchive } from '../../packages/plugin-archive/session-sync/archive-store.js'
import { git, withRepoLock } from '../../packages/plugin-archive/session-sync/git-store.js'
import { collectArchiveRange, collectWorkBuddyRange, mergeSessionEntries } from '../../packages/plugin-daily-report/sync-source.js'
import { collectCodexRange } from '../../packages/plugin-daily-report/codex-source.js'
import { apply as applyArchive } from '../../packages/plugin-archive/index.js'
import { parseCron, cronMatches, nextCronAt } from '../../packages/plugin-archive/cron.js'

const fixtures = fileURLToPath(new URL('../../../.fixtures/session-sync-tests', import.meta.url))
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
const reportLog = async (dir, result) => {
  const text = await readFile(join(dir, 'data', 'logs', 'report', `${result.scope}-${result.period}-${result.key}.jsonl`), 'utf8')
  return JSON.parse(text.trimEnd().split('\n').at(-1))
}

test('upload derives project folders from work directories and retains legacy collection limits', () => scratch(async dir => {
  const now = Date.now(), root = join(dir, 'Developer')
  const parent = join(root, 'shenshui'), project = join(parent, 'Water-Loss-Agent'), cwd = join(project, 'src')
  const ideas = join(root, '创意与灵感')
  await mkdir(cwd, { recursive: true })
  await mkdir(join(ideas, 'docs'), { recursive: true })
  await writeFile(join(project, '.git'), 'gitdir: worktree')
  const config = validateConfig({ categories: [{ name: '旧分类', path: parent }, { path: ideas }], sources: [{ kind: 'dsh', enabled: true }] })
  const locate = createSessionProjectResolver(config)
  assert.deepEqual(await locate(cwd), { project: { path: project, key: 'water-loss-agent', name: 'Water-Loss-Agent' } })
  assert.equal((await locate(join(ideas, 'docs'))).project.name, '创意与灵感')
  assert.equal((await locate(ideas)).project.name, '创意与灵感')
  assert.equal(await locate(join(dir, 'outside')), null)
  assert.equal(await locate('relative/project'), null)
  const portable = createSessionProjectResolver({ categories: [{ path: 'D:\\WorkingSet' }, { path: 'D:\\WorkingSet\\lessons' }] })
  assert.equal((await portable('d:/workingset/Water-Loss-Agent/src')).project.name, 'Water-Loss-Agent')
  assert.equal((await portable('d:/workingset/lessons/docs')).project.name, 'lessons')
  assert.equal(await portable('D:\\WorkingSetElse\\agent'), null)
  const automatic = createSessionProjectResolver(validateConfig({}))
  const home = validateConfig({}).projectRoot
  assert.equal((await automatic(join(home, 'Dev', 'Unmarked-Project', 'src'))).project.name, 'Unmarked-Project')

  const query = {
    listSessions: async () => [{ header: { id: 'one', cwd } }, { header: { id: 'outside', cwd: join(dir, 'outside') } }],
    readSession: async () => ({ events: [{ seq: 1, time: now - 1000, type: 'user/message', data: { content: '完成项目任务' } }] }),
  }
  const collected = await collectSources(config, query, now)
  assert.equal(collected.sessions.length, 1)
  assert.equal(collected.warnings.length, 1)
  assert.equal(collected.warnings[0].code, 'outside-categories')
  const output = join(dir, 'archive')
  await mkdir(output)
  const saved = await saveArchive(output, 'pc-a', collected, now)
  const recordPath = saved.changed.find(path => /^water-loss-agent\/dsh-[a-f0-9]{24}\/meta\.json$/.test(path))
  assert.ok(recordPath)
  const stored = JSON.parse(await readFile(join(output, recordPath), 'utf8'))
  assert.equal(Object.hasOwn(stored, 'id'), false)
  const meta = (await readArchive(output, now - DAY, now + 1)).sessions[0]
  assert.equal(meta.id, 'dsh:one')
  assert.equal(meta.project, 'Water-Loss-Agent')
  assert.equal(meta.projectPath, project)
  assert.equal(meta.cwd, cwd)
  assert.equal((await saveArchive(output, 'pc-a', collected, now + 1)).changed.length, 0)
  const old = { format: stored.format, source: stored.source, sessionId: stored.sessionId, id: 'dsh:one', ...stored }
  await writeFile(join(output, recordPath), JSON.stringify(old, null, 2) + '\n')
  assert.equal((await saveArchive(output, 'pc-a', collected, now + 2)).changed.length, 0)
  assert.equal((await collectSources({ ...config, categories: [] }, query, now)).sessions.length, 0)
  assert.deepEqual(config.categories, [{ path: parent }, { path: ideas }])
  assert.throws(() => validateConfig({ categories: [{ path: 'relative' }] }))
  assert.throws(() => validateConfig({ categories: [{ path: root }, { path: root }] }))
  assert.equal(validateConfig({ categories: [{ path: root }], projectRoot: 'unused-foreign-root' }).categories[0].path, root)
  assert.throws(() => validateConfig({ projectRoot: 'relative-root' }))
}))

test('automatic naming updates existing sessions in place and preserves their older events', () => scratch(async dir => {
  const now = Date.now(), cwd = join(dir, 'Water-Loss-Agent')
  const session = { sessionId: 'existing', id: 'dsh:existing', source: 'dsh', cwd, project: { name: 'Water-Loss-Agent', path: cwd } }
  const event = id => ({ id, time: now - 1000, type: 'user/message', data: { content: id } })
  const collected = { start: now - DAY, errors: [], warnings: [] }
  const first = await saveArchive(dir, 'pc-a', { ...collected, sessions: [{ ...session, category: '深水工作', events: [event('old')] }] }, now)
  assert.ok(first.changed.some(path => path.startsWith('深水工作/water-loss-agent/')))
  const next = await saveArchive(dir, 'pc-a', { ...collected, sessions: [{ ...session, events: [event('new')] }] }, now + 1)
  assert.ok(next.changed.every(path => path.startsWith('深水工作/water-loss-agent/') || path.startsWith('.devices/')))
  const archive = await readArchive(dir, now - DAY, now + 1)
  assert.equal(archive.sessions.length, 1)
  assert.deepEqual(archive.sessions[0].events.map(item => item.id), ['old', 'new'])
}))

test('old uploader archives are copied into project folders once, without losing historical events', () => scratch(async dir => {
  const { a, c } = await repositories(dir), now = Date.now()
  const cwd = 'D:\\WorkingSet\\深水工作\\water-loss-agent'
  const legacyDirectory = join(a, '深水工作', 'pc-a', 'codex', 'legacy-session')
  await mkdir(legacyDirectory, { recursive: true })
  const format = 'personal-session-archive/v1'
  await writeFile(join(a, '.session-archive.json'), JSON.stringify({ format }))
  await writeFile(join(legacyDirectory, 'meta.json'), JSON.stringify({
    format, id: 'codex:old', source: 'codex', sessionId: 'old', cwd,
    projectPath: 'D:\\WorkingSet\\深水工作', deviceId: 'pc-a',
  }))
  await writeFile(join(legacyDirectory, 'messages.jsonl'), jsonl([
    { id: 'old-message', time: now - 100 * DAY, type: 'user/message', data: { content: 'historical request' } },
  ]))
  await git(a, ['add', '.'])
  await git(a, ['commit', '-m', 'legacy archive fixture'])
  await git(a, ['push'])
  const uploader = createRuntime({}, join(dir, 'state-uploader'))
  const collector = createRuntime({}, join(dir, 'state-collector'))
  await configure(uploader, { role: 'uploader', repository: a, deviceId: 'pc-a', sources: [] })
  await configure(collector, { role: 'collector', repository: c, sources: [] })
  assert.equal((await runOnce(uploader)).ok, true)
  assert.equal((await runOnce(collector)).ok, true)
  const projectPath = join(c, '深水工作', 'water-loss-agent')
  const downloaded = await collectArchiveRange(projectPath, 0, now + 1, { projectOnly: true })
  assert.equal(downloaded.sessions[0].events[0].data.content, 'historical request')
  assert.equal((await readArchive(c, 0, now + 1)).sessions.length, 1)
  assert.equal((await collectArchiveRange(c, 0, now + 1)).sessions.length, 1)
  assert.ok(await readFile(join(legacyDirectory, 'meta.json'), 'utf8'))
  await assert.rejects(collectArchiveRange(join(c, '深水工作'), 0, now + 1, { projectOnly: true }), /具体项目目录/)
  assert.equal((await runOnce(uploader)).changed.length, 0)
}))

test('standalone projects store sessions directly and the report reads only direct sessions', () => scratch(async dir => {
  const root = join(dir, 'archive'), now = Date.now()
  await mkdir(root)
  const category = '创意与灵感'
  const projectRoot = join(dir, 'ideas')
  const sessions = [
    { sessionId: 'direct', source: 'codex', category, cwd: projectRoot, project: { name: category, path: projectRoot } },
    { sessionId: 'nested', source: 'codex', category, cwd: join(projectRoot, 'drafts'), project: { name: 'drafts', path: projectRoot } },
  ].map(session => ({ ...session, events: [{ id: session.sessionId, time: now, type: 'user/message', data: { content: 'fixture' } }] }))
  const saved = await saveArchive(root, 'pc-a', { sessions, start: now, errors: [], warnings: [] }, now)
  assert.ok(saved.changed.some(path => /^创意与灵感\/codex-[a-f0-9]{24}\/meta\.json$/.test(path)))
  assert.ok(!saved.changed.some(path => path.startsWith('创意与灵感/创意与灵感/')))
  const whole = await readArchive(root, now, now + 1)
  assert.deepEqual(whole.sessions.map(session => session.sessionId).sort(), ['direct', 'nested'])
  const direct = await collectArchiveRange(join(root, category), now, now + 1, { projectOnly: true })
  assert.deepEqual(direct.sessions.map(session => session.sessionId), ['direct'])
  const older = await collectArchiveRange(join(root, category), 0, now, { projectOnly: true })
  assert.deepEqual(older.sessions, [])
}))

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
async function codexFixture(dir, now, id = 'codex-one', cwd = 'D:\\WorkingSet\\项目甲') {
  const root = join(dir, 'codex'), file = join(root, '2020', '01', '01', id + '.jsonl')
  await mkdir(join(root, '2020', '01', '01'), { recursive: true })
  const rows = [
    { type: 'session_meta', timestamp: stamp(now - 200 * DAY), payload: { id, cwd } },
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
  const projectRoot = join(dir, 'WorkingSet'), project = join(projectRoot, '项目甲')
  const inputA = await codexFixture(join(dir, 'input-a'), now, 'session-a', project)
  const inputB = await codexFixture(join(dir, 'input-b'), now, 'session-b', project)
  const rtA = createRuntime({}, join(dir, 'state-a')), rtB = createRuntime({}, join(dir, 'state-b')), rtC = createRuntime({}, join(dir, 'state-c'))
  for (const [rt, repository, input, deviceId] of [[rtA, a, inputA, 'pc-a'], [rtB, b, inputB, 'pc-b']]) await configure(rt, { role: 'uploader', repository, deviceId, projectRoot, sources: [{ kind: 'codex', path: input.root, enabled: true }] })
  await configure(rtC, { role: 'collector', repository: c, deviceId: 'pc-c', projectRoot, sources: [] })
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
  const projectRoot = join(dir, 'WorkingSet')
  const header = { id: 'same-session', cwd: join(projectRoot, '项目甲') }
  const events = [
    { seq: 1, type: 'turn/start', time: now - 6000, data: {} },
    { seq: 2, type: 'user/message', time: now - 5000, data: { content: [{ type: 'text', text: '实现项目甲功能' }] } },
    { seq: 3, type: 'assistant/message', time: now - 4000, data: { message: { content: [{ type: 'text', text: '已完成' }] } } },
    { seq: 4, type: 'turn/end', time: now - 3000, data: { reason: { kind: 'completed' } } },
  ]
  const query = { listSessions: async () => [{ header }], readSession: async () => ({ events }) }
  const uploader = createRuntime({ sessionQuery: query }, join(dir, 'state'))
  await configure(uploader, { role: 'uploader', repository: a, deviceId: 'pc-a', projectRoot, sources: [{ kind: 'dsh', enabled: true }] })
  assert.equal((await runOnce(uploader)).ok, true)
  const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
  const reportDir = join(dir, 'report-plugin'); await mkdir(join(reportDir, '.report'), { recursive: true })
  for (const file of ['index.js', 'interaction-review.js', 'package.json', 'project-scope.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'sync-source.js', 'sync-git.js']) await copyFile(join(source, file), join(reportDir, file))
  await writeFile(join(reportDir, '.report', 'config.json'), JSON.stringify({
    sources: [{ kind: 'dsh', enabled: true }, { kind: 'sync', path: c, enabled: true }], outputs: [join(dir, 'reports')],
    projects: [{ name: '项目甲', path: header.cwd, scope: 'work' }, { name: '项目乙', path: join(projectRoot, '项目乙'), scope: 'study' }], migrated: true, scopesMigrated: true,
  }))
  const { apply: reportApply } = await import(pathToFileURL(join(reportDir, 'index.js')).href)
  const routes = new Map()
  reportApply({ sessionQuery: query, webServer: { register: d => { routes.set(d.path, d.handler); return () => {} } }, effect: (setup, name) => { if (!name.endsWith('.scheduler')) setup() } }, { root: join(dir, 'reports'), dataRoot: join(dir, 'data') })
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
  assert.equal((await reportLog(dir, work)).diagnostics.syncDevices.length, 1)
  assert.equal(work.meta.sourceErrors.length, 0)
  query.listSessions = async () => []
  const remoteOnly = await invoke('work')
  assert.equal(remoteOnly.meta.stats.sessions, 1, JSON.stringify(remoteOnly))
  assert.equal(remoteOnly.meta.stats.completed, 1)
  assert.equal((await invoke('study')).meta.stats.sessions, 0)
}))

test('offline queues resolve current projects and warn about sessions outside the scope', () => scratch(async dir => {
  const { a } = await repositories(dir), now = Date.now(), root = join(dir, 'projects')
  const project = join(root, 'Water-Loss-Agent')
  const input = await codexFixture(join(dir, 'input'), now, 'offline-project', join(project, 'src'))
  const rt = createRuntime({}, join(dir, 'state'))
  const config = { role: 'uploader', repository: a, deviceId: 'pc-a', categories: [{ name: '旧分类', path: root }], sources: [{ kind: 'codex', path: input.root, enabled: true }] }
  await configure(rt, config)
  const remote = await git(a, ['remote', 'get-url', 'origin'])
  await git(a, ['remote', 'set-url', 'origin', join(dir, 'missing.git')])
  assert.equal((await runOnce(rt)).ok, false)
  await rm(input.file)
  await configure(rt, { ...config, categories: [{ path: project }] })
  await git(a, ['remote', 'set-url', 'origin', remote])
  const uploaded = await runOnce(rt)
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded))
  const archived = await readArchive(a, now - DAY, Date.now() + 1)
  assert.equal(archived.sessions.length, 1)
  assert.equal(archived.sessions[0].projectPath, project)
  assert.equal(archived.sessions[0].project, 'Water-Loss-Agent')
  await atomic(join(rt.stateRoot, 'pending.json'), JSON.stringify({
    queueKey: a.replace(/\\/g, '/').toLowerCase() + ':pc-a',
    sessions: [{ id: 'codex:excluded', sessionId: 'excluded', source: 'codex', cwd: join(root, 'outside'),
      project: { key: '旧分类', path: root }, events: [{ id: 'one', time: Date.now() - 1000, type: 'user/message', data: { content: 'pending' } }] }],
  }))
  await configure(rt, { ...config, categories: [] })
  const excluded = await runOnce(rt)
  assert.equal(excluded.ok, true, JSON.stringify(excluded))
  assert.equal(excluded.sessions, 0)
  assert.equal(excluded.warnings.length, 1)
  assert.equal(excluded.warnings[0].code, 'outside-categories')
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

test('reports combine manually mapped Windows and Mac paths under one project name', () => scratch(async dir => {
  const { a, c } = await repositories(dir), now = Date.now()
  const events = [
    { id: 'start', seq: 1, time: now - 5000, type: 'turn/start', data: {} },
    { id: 'request', seq: 2, time: now - 4000, type: 'user/message', data: { content: '完成漏损分析功能' } },
    { id: 'result', seq: 3, time: now - 3000, type: 'assistant/message', data: { message: { content: '已完成漏损分析模块。' } } },
    { id: 'end', seq: 4, time: now - 2000, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const sessions = [
    { id: 'dsh:windows', sessionId: 'windows', source: 'dsh', cwd: 'D:\\WorkingSet\\深水工作\\water-loss-agent\\src', project: { key: '深水工作', path: 'D:\\WorkingSet\\深水工作' }, events },
    { id: 'dsh:mac', sessionId: 'mac', source: 'dsh', category: 'shenshui', cwd: '/Users/remote/shenshui/water-loss-agent', project: { key: 'shenshui', path: '/Users/remote/shenshui', name: 'water-loss-agent' }, events },
    { id: 'dsh:study', sessionId: 'study', source: 'dsh', cwd: 'D:\\WorkingSet\\学习\\notes', project: { key: '学习', path: 'D:\\WorkingSet\\学习' }, events },
    { id: 'dsh:unknown', sessionId: 'unknown', source: 'dsh', category: '未知分类', cwd: '/Users/remote/shenshui/unknown', project: { key: '未知分类', path: '/Users/remote/shenshui', name: 'unknown' }, events },
  ]
  await saveArchive(a, 'pc-test', { sessions, start: now - DAY, errors: [], warnings: [] }, now)
  await git(a, ['add', '.']); await git(a, ['commit', '-m', 'fixture archives']); await git(a, ['push'])
  const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
  const reportDir = join(dir, 'report-plugin'); await mkdir(join(reportDir, '.report'), { recursive: true })
  for (const file of ['index.js', 'interaction-review.js', 'package.json', 'project-scope.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'sync-source.js', 'sync-git.js']) await copyFile(join(source, file), join(reportDir, file))
  const projects = [
    { name: '漏损智能体', scope: 'work', paths: ['D:\\WorkingSet\\深水工作\\water-loss-agent', '/Users/remote/shenshui/water-loss-agent'] },
    { name: '学习笔记', scope: 'study', paths: ['D:\\WorkingSet\\学习\\notes'] },
  ]
  const file = join(reportDir, '.report', 'config.json')
  await writeFile(file, JSON.stringify({ version: 8, sources: [{ kind: 'sync', path: c, enabled: true }], projects,
    outputs: [join(dir, 'reports')], migrated: true, scopesMigrated: true }))
  const { apply: reportApply } = await import(pathToFileURL(join(reportDir, 'index.js')).href)
  const routes = new Map(), modelInputs = []
  let model = null
  const localDirectory = join(dir, 'local-project')
  const localReads = []
  let localRecords = [{ header: { id: 'local', cwd: localDirectory } }]
  const localEvents = events.map(event => ({ ...event, data: { ...event.data, ...(event.type === 'user/message' ? { content: '本机项目任务' } : {}) } }))
  reportApply({ get: name => name === 'llm' ? model : null, sessionQuery: {
    listSessions: async () => localRecords,
    readSession: async id => {
      localReads.push(id)
      if (id === 'broken') throw new Error('cannot read session')
      return { events: localEvents }
    },
  },
    webServer: { register: definition => { routes.set(definition.path, definition.handler); return () => {} } },
    effect: (setup, name) => { if (!name.endsWith('.scheduler')) setup() },
  }, { root: join(dir, 'reports'), dataRoot: join(dir, 'data'), maxSessions: 4 })
  const invoke = async (path, body) => {
    const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    request.method = body ? 'POST' : 'GET'
    request.url = path
    let status, result
    await routes.get(path.split('?')[0])(request, { writeHead(code) { status = code }, end(text) { result = JSON.parse(text) } })
    return { status, ...result }
  }
  assert.equal(routes.has('/report/preview'), false)
  const work = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(work.ok, true, JSON.stringify(work))
  assert.equal(work.meta.stats.sessions, 2)
  assert.deepEqual(work.meta.projects, { 漏损智能体: 2 })
  assert.equal(work.meta.unclassifiedSessions, undefined)
  assert.equal(work.meta.classification, undefined)
  assert.equal(work.meta.sourceErrors.length, 0)
  assert.equal([...work.text.matchAll(/^### 漏损智能体：/gm)].length, 1)
  assert.doesNotMatch(work.text, /未归类|未知分类/)
  const study = await invoke('/report/generate', { scope: 'study', period: 'daily' })
  assert.equal(study.meta.stats.sessions, 1)
  assert.deepEqual(study.meta.projects, { 学习笔记: 1 })
  model = { async *stream(input) { modelInputs.push(input.messages[0].content[0].text); yield { type: 'text-delta', text: '### 漏损智能体：漏损分析\n1. 完成分析模块。\n\n产出：分析模块。' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  assert.equal((await invoke('/report/generate', { scope: 'work', period: 'daily' })).meta.model.fallback, false)
  assert.match(modelInputs[0], /\[项目\] 漏损智能体\n/)
  assert.doesNotMatch(modelInputs[0], /\[分类\]|项目名：/)
  const before = await readFile(file, 'utf8')
  for (const patch of [
    { projects: [{ name: '工作', paths: ['relative'] }] },
    { projects: [{ name: '工作', paths: [] }] },
    { projects: [{ name: '', paths: ['/work'] }] },
    { projects: [{ name: '工作', paths: ['/work'] }, { name: '工作', paths: ['/other'] }] },
    { projects: [{ name: '工作', paths: ['/work'] }, { name: '学习', scope: 'study', paths: ['/work'] }] },
    { categories: [] },
    { projectAliases: [] },
  ]) {
    assert.equal((await invoke('/report/config', patch)).status, 400)
    assert.equal(await readFile(file, 'utf8'), before)
  }
  model = null
  const saved = await invoke('/report/config', { sources: [], projects: [{ name: '手动档案目录', scope: 'work', paths: [join(c, '深水工作'), join(c, 'shenshui')] }] })
  assert.equal(saved.ok, true)
  const byDirectory = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(byDirectory.ok, true, JSON.stringify(byDirectory))
  assert.equal(byDirectory.meta.stats.sessions, 2)
  assert.equal((await reportLog(dir, byDirectory)).diagnostics.syncDevices.length, 1)
  assert.deepEqual(byDirectory.meta.projects, { 手动档案目录: 2 })
  assert.match(byDirectory.text, /^### 手动档案目录：/m)
  const archivePath = join(c, '深水工作', 'water-loss-agent')
  const explicit = await invoke('/report/config', { sources: [{ kind: 'dsh' }], projects: [{ name: '漏损智能体', directories: [archivePath, localDirectory] }] })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.projects[0].archivePath, archivePath)
  assert.equal(explicit.projects[0].localPath, localDirectory)
  const both = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(both.ok, true, JSON.stringify(both))
  assert.deepEqual(both.meta.projects, { 漏损智能体: 2 })
  assert.match(both.text, /本机项目任务/)
  assert.match(both.text, /完成漏损分析功能/)
  await mkdir(join(localDirectory, 'Water-Loss-Agent', 'src'), { recursive: true })
  await mkdir(join(localDirectory, 'docs'), { recursive: true })
  const extraLocal = join(dir, 'another-project')
  await mkdir(extraLocal)
  localRecords = [
    { header: { id: 'local', cwd: join(localDirectory, 'Water-Loss-Agent', 'src') } },
    { header: { id: 'root', cwd: localDirectory } },
    { header: { id: 'outside', cwd: join(dir, 'local-project-other') } },
    { header: { id: 'another', cwd: extraLocal } },
  ]
  const invalidRoots = await invoke('/report/config', { projectRoots: { work: [join(dir, 'missing')] } })
  assert.equal(invalidRoots.status, 400)
  const beforeInvalidSource = await readFile(file, 'utf8')
  for (const path of ['relative/path', join(dir, 'missing'), join(dir, 'ordinary-folder')]) {
    await mkdir(join(dir, 'ordinary-folder'), { recursive: true })
    assert.equal((await invoke('/report/config', { sources: [{ path }] })).status, 400)
    assert.equal(await readFile(file, 'utf8'), beforeInvalidSource)
  }
  const legacyRoots = JSON.parse(await readFile(file, 'utf8'))
  legacyRoots.version = 8
  legacyRoots.projectRoots = { work: [localDirectory] }
  legacyRoots.archiveSources = { work: [c] }
  await writeFile(file, JSON.stringify(legacyRoots))
  const previousRoots = await invoke('/report/config')
  assert.deepEqual(previousRoots.projectRoots.work, [localDirectory, c])
  assert.ok(previousRoots.sources.some(source => source.kind === 'sync' && source.path === c))
  const configuredRoots = await invoke('/report/config', {
    sources: [{ kind: 'dsh' }, { path: c }],
    projectRoots: { work: [localDirectory, extraLocal, archivePath, c, c] },
  })
  assert.equal(configuredRoots.ok, true)
  assert.deepEqual(configuredRoots.projectRoots.work, [localDirectory, extraLocal, archivePath, c])
  assert.equal(configuredRoots.projects[0].name, '漏损智能体')
  const detected = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(detected.ok, true, JSON.stringify(detected))
  assert.deepEqual(detected.meta.projects, { 'water-loss-agent': 3, notes: 1, unknown: 1, 'local-project': 1, 'another-project': 1 })
  const log = await reportLog(dir, detected)
  assert.equal(log.diagnostics.files.sync, 4)
  assert.equal(log.diagnostics.excludedSessions, 1)
  const stored = JSON.parse(await readFile(join(dir, 'reports', 'work', 'daily', detected.key, 'meta.json'), 'utf8'))
  for (const field of ['runId', 'plugin', 'projectScope', 'files', 'syncDevices', 'excludedSessions']) {
    assert.equal(Object.hasOwn(stored, field), false, field)
  }
  assert.equal(stored.stats.sessions, detected.meta.stats.sessions)
  assert.match(stored.draftSha256, /^[a-f\d]{64}$/)
  assert.equal(localReads.includes('outside'), false)
  assert.equal([...detected.text.matchAll(/^### water-loss-agent：/gm)].length, 1)
  assert.doesNotMatch(detected.text, /^### 漏损智能体：/m)
  const moved = join(dir, 'moved-project')
  await mkdir(moved)
  const reusedRoots = await invoke('/report/config', { projectRoots: { work: [moved] } })
  assert.equal(reusedRoots.ok, true)
  await rm(moved, { recursive: true })
  const unavailable = await invoke('/report/status?scope=work')
  assert.deepEqual(unavailable.config.unreadableProjectPaths, [moved])
  const withUnavailable = await invoke('/report/config', { projectRoots: { work: [moved, localDirectory] } })
  assert.equal(withUnavailable.ok, true)
  localRecords = ['broken', 'first', 'second', 'third', 'over-limit'].map(id => ({ header: { id, cwd: localDirectory } }))
  const partial = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(partial.ok, true)
  assert.equal(partial.meta.stats.sessions, 3)
  assert.equal(partial.meta.unreadable.length, 1)
  assert.equal(localReads.includes('over-limit'), false)
  assert.match(partial.text, /读取上限/)
  assert.match(partial.text, /1 条会话或档案读取失败/)
  const single = join(dir, 'single-project')
  await mkdir(join(single, 'src'), { recursive: true })
  await mkdir(join(single, 'docs'))
  await mkdir(join(single, 'fixtures'))
  await writeFile(join(single, 'package.json'), '{}')
  localRecords = [
    { header: { id: 'single', cwd: join(single, 'src') } },
    { header: { id: 'fixtures', cwd: join(single, 'fixtures') } },
  ]
  assert.equal((await invoke('/report/config', {
    projectRoots: { work: [single] },
  })).ok, true)
  const standalone = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.deepEqual(standalone.meta.projects, { 'single-project': 2 })
  assert.equal((await invoke('/report/config', { projectRoots: { work: [archivePath], study: [join(c, '学习', 'notes')] } })).ok, true)
  const archiveOnly = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.deepEqual(archiveOnly.meta.projects, { 'water-loss-agent': 1 })
  const onlyStudy = await invoke('/report/generate', { scope: 'study', period: 'daily' })
  assert.deepEqual(onlyStudy.meta.projects, { notes: 1 })
  assert.equal((await invoke('/report/config', { sources: [{ kind: 'dsh' }] })).ok, true)
  const withoutSource = await invoke('/report/generate', { scope: 'work', period: 'daily' })
  assert.equal(withoutSource.meta.stats.sessions, 0)
  assert.match(withoutSource.meta.sourceErrors[0].message, /会话来源/)
  assert.equal((await invoke('/report/config', {
    projectRoots: { work: [] },
  })).ok, true)
  const cleared = await invoke('/report/config', { projects: [] })
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.projects, [])
  assert.equal((await invoke('/report/generate', { scope: 'work', period: 'daily' })).error, 'no-project')
  const legacy = { sources: [], outputs: [], version: 6, projects: [{ name: '旧项目', path: 'D:\\WorkingSet\\old', scope: 'study' }] }
  await writeFile(file, JSON.stringify(legacy))
  const migrated = await invoke('/report/config')
  assert.equal(migrated.ok, true)
  assert.equal(migrated.projects[0].name, '旧项目')
  assert.deepEqual(migrated.projects[0].paths, ['D:/WorkingSet/old'])
  assert.equal(migrated.projects[0].scope, 'study')
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 8)
  const backup = join(reportDir, '.report', 'config-before-manual-projects.json')
  assert.deepEqual(JSON.parse(await readFile(backup, 'utf8')), legacy)
  await writeFile(file, JSON.stringify({ version: 7, categories: [{ name: '兼容项目', scope: 'work', paths: ['/work'], match: ['alias'] }] }))
  assert.equal((await invoke('/report/config')).projects[0].name, '兼容项目')
  assert.deepEqual(JSON.parse(await readFile(backup, 'utf8')), legacy)
}))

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

test('session sync status reads only device checkpoints, while export still validates session transcripts', () => scratch(async dir => {
  const { a } = await repositories(dir)
  const stateRoot = join(dir, 'state')
  await configure(createRuntime({}, stateRoot), { repository: a, sources: [] })
  const format = 'personal-session-archive/v1'
  await atomic(join(a, '.session-archive.json'), JSON.stringify({ format }))
  await atomic(join(a, '.devices', 'pc-a.json'), JSON.stringify({ format, deviceId: 'pc-a' }))
  const brokenRecord = join(a, 'project', 'legacy-device', 'codex', 'broken-session')
  await atomic(join(brokenRecord, 'meta.json'), JSON.stringify({ format, source: 'codex', sessionId: 'broken-session' }))
  await atomic(join(brokenRecord, 'messages.jsonl'), 'broken-json\n')
  const routes = new Map()
  apply({ sessionQuery: {}, effect: (fn, name) => { if (!name.endsWith('.scheduler')) fn() },
    webServer: { register: item => { routes.set(item.path, item.handler); return () => {} } } }, { stateRoot })
  const get = async path => {
    const req = Readable.from([])
    req.method = 'GET'; req.url = path
    let result
    await routes.get(path)(req, { writeHead() {}, end(body) { result = JSON.parse(body) } })
    return result
  }
  const status = await get('/session-sync/status')
  assert.equal(status.ok, true)
  assert.deepEqual(status.devices.map(item => item.deviceId), ['pc-a'])
  assert.deepEqual(status.deviceErrors, [])
  const archive = await get('/session-sync/v1/export')
  assert.equal(archive.errors.length, 1)
  await atomic(join(a, '.devices', 'bad.json'), 'broken-json')
  const after = await get('/session-sync/status')
  assert.deepEqual(after.devices, status.devices)
  assert.equal(after.deviceErrors.length, 1)
  assert.match(after.deviceErrors[0].path, /bad\.json$/)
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
