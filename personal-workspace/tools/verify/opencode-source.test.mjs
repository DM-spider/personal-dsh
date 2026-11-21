import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { collectOpenCodeRange, resolveOpenCodeDatabase } from '../../packages/plugin-daily-report/opencode-source.js'

const at = (iso) => Date.parse(iso)
const DAY = 86_400_000

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-source-'))
  const dbFile = join(dir, 'opencode.db')
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `)
  const session = db.prepare('INSERT INTO session_v2 (id, parent_id, directory, title) VALUES (?, ?, ?, ?)')
  session.run('ses_1', null, '/work/login', '修复登录')
  session.run('ses_2', 'ses_1', '/work/login', '子代理排查')
  session.run('ses_old', null, '/work/login', '窗口外的旧会话')

  const message = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
  message.run('msg_u1', 'ses_1', 'user', 1, at('2026-11-20T02:00:00.000Z'), JSON.stringify({ time: { created: at('2026-11-20T02:00:00.000Z') }, text: '帮我修登录' }))
  message.run('msg_a1', 'ses_1', 'assistant', 2, at('2026-11-20T02:01:00.000Z'), JSON.stringify({
    time: { created: at('2026-11-20T02:01:00.000Z') },
    content: [{ type: 'reasoning', text: '先看看代码' }, { type: 'text', text: '已经修好了。' }],
    finish: 'stop',
  }))
  message.run('msg_i1', 'ses_1', 'idle', 3, at('2026-11-20T02:02:00.000Z'), JSON.stringify({ time: { created: at('2026-11-20T02:02:00.000Z') }, outcome: 'succeeded' }))
  message.run('msg_u2', 'ses_2', 'user', 1, at('2026-11-20T02:05:00.000Z'), JSON.stringify({ time: { created: at('2026-11-20T02:05:00.000Z') }, text: '子代理请求' }))
  message.run('msg_a2', 'ses_2', 'assistant', 2, at('2026-11-20T02:06:00.000Z'), JSON.stringify({ time: { created: at('2026-11-20T02:06:00.000Z') }, content: [{ type: 'text', text: '子代理结论' }], finish: 'stop' }))
  message.run('msg_u3', 'ses_old', 'user', 1, at('2026-10-01T02:00:00.000Z'), JSON.stringify({ time: { created: at('2026-10-01T02:00:00.000Z') }, text: '很久以前' }))
  message.run('msg_a3', 'ses_old', 'assistant', 2, at('2026-10-01T02:01:00.000Z'), JSON.stringify({ time: { created: at('2026-10-01T02:01:00.000Z') }, content: [{ type: 'text', text: '旧结论' }], finish: 'stop' }))

  const part = db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  part.run('msg_a1', 'ses_1', 1, 'tool', 'call_1', at('2026-11-20T02:01:10.000Z'), at('2026-11-20T02:01:20.000Z'), JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' } } }))
  part.run('msg_a1', 'ses_1', 2, 'tool', 'call_2', at('2026-11-20T02:01:30.000Z'), at('2026-11-20T02:01:40.000Z'), JSON.stringify({ type: 'tool', tool: 'edit', state: { status: 'error', input: { filePath: 'a.ts' }, error: 'permission denied' } }))

  db.close()
  return { dir, dbFile }
}

test('OpenCode 适配器读出会话、轮次、工具部件与完成状态', async () => {
  const { dir, dbFile } = await fixture()
  try {
    const window = { start: at('2026-11-19T16:00:00.000Z'), end: at('2026-11-20T16:00:00.000Z') }
    const out = await collectOpenCodeRange({ root: dbFile, ...window })
    assert.equal(out.files, 3)
    assert.deepEqual(out.unreadable, [])
    assert.deepEqual(out.sessions.map((session) => session.id).sort(), ['opencode:ses_1', 'opencode:ses_2'])

    const session = out.sessions.find((item) => item.id === 'opencode:ses_1')
    assert.equal(session.title, '修复登录')
    assert.equal(session.cwd, '/work/login')
    assert.equal(session.interactionOrigin, 'human')
    assert.equal(session.turns.length, 1)
    const turn = session.turns[0]
    assert.equal(turn.requests[0].text, '帮我修登录')
    assert.deepEqual(turn.results.map((item) => item.text), ['已经修好了。'])
    assert.deepEqual(turn.actions.map((item) => item.name), ['bash', 'edit'])
    assert.equal(turn.errors.length, 1)
    assert.equal(turn.errors[0].tool, 'edit')
    assert.match(turn.errors[0].message, /permission denied/)
    assert.equal(turn.endKind, 'completed')

    const agent = out.sessions.find((item) => item.id === 'opencode:ses_2')
    assert.equal(agent.interactionOrigin, 'agent')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OpenCode 适配器支持数据目录、humanOnly 与空窗口', async () => {
  const { dir } = await fixture()
  try {
    assert.equal(await resolveOpenCodeDatabase(dir), join(dir, 'opencode.db'))
    const window = { start: at('2026-11-19T16:00:00.000Z'), end: at('2026-11-20T16:00:00.000Z') }
    const out = await collectOpenCodeRange({ root: dir, ...window, humanOnly: true })
    assert.deepEqual(out.sessions.map((session) => session.id), ['opencode:ses_1'])

    const empty = await collectOpenCodeRange({ root: dir, start: at('2026-11-01T00:00:00.000Z'), end: at('2026-11-02T00:00:00.000Z') })
    assert.deepEqual(empty.sessions, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('找不到 OpenCode 数据库时给出可读的失败原因', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-source-empty-'))
  try {
    assert.equal(await resolveOpenCodeDatabase(dir), null)
    const out = await collectOpenCodeRange({ root: dir, start: 0, end: DAY })
    assert.deepEqual(out.sessions, [])
    assert.match(out.unreadable[0].message, /opencode\.db/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
