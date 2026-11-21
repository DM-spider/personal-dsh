import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { collectAlmaRange, resolveAlmaDatabase } from '../../packages/plugin-daily-report/alma-source.js'

const at = (iso) => Date.parse(iso)
const DAY = 86_400_000

function message(role, parts) {
  return JSON.stringify({ id: 'm-' + role, role, parts })
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'alma-source-'))
  const dbFile = join(dir, 'chat_threads.db')
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT);
    CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, workspace_id TEXT, parent_thread_id TEXT, metadata TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, slot_id TEXT, message TEXT, timestamp TEXT);
  `)
  db.prepare('INSERT INTO workspaces (id, path) VALUES (?, ?)').run('w1', '/work/water-loss')
  db.prepare('INSERT INTO chat_threads (id, title, workspace_id, parent_thread_id, metadata) VALUES (?, ?, ?, ?, ?)')
    .run('t1', '修复漏损报表', 'w1', null, JSON.stringify({ activePath: ['u1', 'a1'] }))
  db.prepare('INSERT INTO chat_threads (id, title, workspace_id, parent_thread_id, metadata) VALUES (?, ?, ?, ?, ?)')
    .run('t2', '子代理任务', 'w1', 't1', null)

  const rows = [
    ['m1', 't1', 'u1', message('user', [{ type: 'text', text: '把日报里的漏损口径改掉' }]), '2026-11-18T02:00:00.000Z'],
    ['m2', 't1', 'a1', message('assistant', [
      { type: 'step-start' },
      { type: 'reasoning', text: '内部思考不该进报告' },
      { type: 'text', text: '已经改好口径。' },
      { type: 'tool-Bash', toolCallId: 'c1', state: 'output-error', input: { command: 'grep x' }, errorText: 'rg is missing' },
      { type: 'tool-Write', toolCallId: 'c2', state: 'output-available', input: { file_path: '/work/water-loss/report.md' } },
    ]), '2026-11-18T02:03:00.000Z'],
    ['m3', 't1', 'x1', message('assistant', [{ type: 'text', text: '旁支内容不该进报告' }]), '2026-11-18T02:04:00.000Z'],
    ['m4', 't2', 'u2', message('user', [{ type: 'text', text: '子代理请求' }]), '2026-11-18T02:05:00.000Z'],
    ['m5', 't2', 'a2', message('assistant', [{ type: 'text', text: '子代理结论' }]), '2026-11-18T02:06:00.000Z'],
  ]
  const insert = db.prepare('INSERT INTO chat_messages (id, thread_id, slot_id, message, timestamp) VALUES (?, ?, ?, ?, ?)')
  for (const row of rows) insert.run(...row)
  db.close()
  return { dir, dbFile }
}

test('Alma 适配器从 SQLite 读出会话、轮次、工具与报错', async () => {
  const { dir, dbFile } = await fixture()
  try {
    const window = { start: at('2026-11-17T16:00:00.000Z'), end: at('2026-11-18T16:00:00.000Z') }
    const out = await collectAlmaRange({ root: dbFile, ...window })
    assert.equal(out.files, 2)
    assert.deepEqual(out.unreadable, [])
    const human = out.sessions.find((session) => session.id === 'alma:t1')
    assert.ok(human)
    assert.equal(human.source, 'alma')
    assert.equal(human.title, '修复漏损报表')
    assert.equal(human.cwd, '/work/water-loss')
    assert.equal(human.interactionOrigin, 'human')
    assert.equal(human.turns.length, 1)
    const turn = human.turns[0]
    assert.equal(turn.requests[0].text, '把日报里的漏损口径改掉')
    assert.deepEqual(turn.results.map((item) => item.text), ['已经改好口径。'])
    assert.deepEqual(turn.actions.map((item) => item.name), ['Bash', 'Write'])
    assert.equal(turn.errors.length, 1)
    assert.equal(turn.errors[0].tool, 'Bash')
    assert.match(turn.errors[0].message, /rg is missing/)
    assert.equal(turn.endKind, 'completed')

    const agent = out.sessions.find((session) => session.id === 'alma:t2')
    assert.equal(agent.interactionOrigin, 'agent')
    assert.equal(agent.turns[0].requests[0].text, '子代理请求')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Alma 适配器只取当前分支，并在 humanOnly 时跳过子代理线程', async () => {
  const { dir, dbFile } = await fixture()
  try {
    const window = { start: at('2026-11-17T16:00:00.000Z'), end: at('2026-11-18T16:00:00.000Z') }
    const out = await collectAlmaRange({ root: dbFile, ...window, humanOnly: true })
    assert.deepEqual(out.sessions.map((session) => session.id), ['alma:t1'])
    assert.ok(!JSON.stringify(out.sessions).includes('旁支内容'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Alma 来源可以指向数据目录，也支持窗口内没有消息', async () => {
  const { dir } = await fixture()
  try {
    assert.equal(await resolveAlmaDatabase(dir), join(dir, 'chat_threads.db'))
    assert.equal(await resolveAlmaDatabase(join(dir, 'chat_threads.db')), join(dir, 'chat_threads.db'))
    const out = await collectAlmaRange({ root: dir, start: at('2026-11-01T00:00:00.000Z'), end: at('2026-11-02T00:00:00.000Z') })
    assert.deepEqual(out.sessions, [])
    assert.equal(out.files, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('找不到 Alma 数据库时给出可读的失败原因', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alma-source-empty-'))
  try {
    assert.equal(await resolveAlmaDatabase(dir), null)
    const out = await collectAlmaRange({ root: dir, start: 0, end: DAY })
    assert.deepEqual(out.sessions, [])
    assert.match(out.unreadable[0].message, /chat_threads\.db/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
