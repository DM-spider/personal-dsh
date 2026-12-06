import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { collectAntigravityRange, resolveAntigravityDatabase } from '../../packages/plugin-daily-report/antigravity-source.js'

const at = (iso) => Date.parse(iso)
const DAY = 86_400_000

const SUMMARIES_DDL = `CREATE TABLE conversation_summaries (
  conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
  step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
  status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', project_id text NOT NULL DEFAULT '',
  agent_name text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
  nesting_depth integer NOT NULL DEFAULT 0, battle_id text NOT NULL DEFAULT '', winning_conversation_id text NOT NULL DEFAULT '',
  not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
  last_user_input_time datetime NOT NULL, last_user_input_step_index integer NOT NULL DEFAULT -1,
  app_data_dir text NOT NULL DEFAULT '', raw_summary blob, group_id text NOT NULL DEFAULT ''
)`

const FTS_DDL = `CREATE VIRTUAL TABLE conversations_fts USING fts5(
  conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
  last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED,
  user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED,
  title, workspace, project, user_body, agent_body,
  tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3'
)`

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'antigravity-source-'))
  const dbFile = join(dir, 'conversation_summaries.db')
  const db = new DatabaseSync(dbFile)
  db.exec(SUMMARIES_DDL)
  db.exec(FTS_DDL)

  const summary = db.prepare(`INSERT INTO conversation_summaries
    (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, last_user_input_time)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  summary.run('c1', '接口联调', '把登录接口接到网关', '2026-11-20T03:00:00Z', '["file:///work/agy"]', '', '2026-11-20T03:00:00Z')
  summary.run('c2', '子代理：查日志', '查一下网关日志', '2026-11-20T03:10:00Z', 'file:///work/agy', 'c1', '2026-11-20T03:10:00Z')
  summary.run('c3', '旧会话', '上个月的活', '2026-10-01T03:00:00Z', '["file:///work/agy"]', '', '2026-10-01T03:00:00Z')

  const chunk = db.prepare(`INSERT INTO conversations_fts
    (conversation_id, chunk_index, last_step_created_at, title, user_body, agent_body)
    VALUES (?, ?, ?, ?, ?, ?)`)
  chunk.run('c1', 0, '2026-11-20T02:00:00Z', '接口联调', '把登录接口接到网关', '已经接好了，网关有鉴权。')
  chunk.run('c1', 1, BigInt(at('2026-11-20T02:30:00Z')) * 1_000_000n + 123n, '接口联调', '再补一个失败用例', '失败用例通过。')
  chunk.run('c1', 2, BigInt(at('2026-10-01T02:00:00Z')) * 1_000_000n, '接口联调', '上个月的内容', '上个月的结论')
  chunk.run('c1', 3, 0, '接口联调', '补充验收说明', '已记录验收范围。')
  chunk.run('c3', 0, '2026-10-01T02:00:00Z', '旧会话', '上个月的活', '做完了')

  db.close()
  return { dir, dbFile }
}

test('Antigravity 适配器从索引库读出会话、chunk 轮次与项目目录', async () => {
  const { dir, dbFile } = await fixture()
  try {
    const window = { start: at('2026-11-19T16:00:00.000Z'), end: at('2026-11-20T16:00:00.000Z') }
    const out = await collectAntigravityRange({ root: dbFile, ...window })
    assert.equal(out.files, 3)
    assert.deepEqual(out.unreadable, [])
    assert.deepEqual(out.sessions.map((session) => session.id).sort(), ['antigravity:c1', 'antigravity:c2'])

    const session = out.sessions.find((item) => item.id === 'antigravity:c1')
    assert.equal(session.title, '接口联调')
    assert.equal(session.cwd, '/work/agy')
    assert.equal(session.interactionOrigin, 'human')
    assert.equal(session.turns.length, 3)
    assert.deepEqual(session.turns.map((turn) => turn.requests[0].text), ['把登录接口接到网关', '再补一个失败用例', '补充验收说明'])
    assert.deepEqual(session.turns.map((turn) => turn.results[0].text), ['已经接好了，网关有鉴权。', '失败用例通过。', '已记录验收范围。'])
    assert.equal(session.turns[1].startedAt, at('2026-11-20T02:30:00Z'))
    assert.equal(session.turns[2].startedAt, at('2026-11-20T03:00:00Z'))
    assert.equal(session.turns[0].endKind, 'completed')
    assert.ok(!JSON.stringify(session).includes('上个月'))

    const agent = out.sessions.find((item) => item.id === 'antigravity:c2')
    assert.equal(agent.interactionOrigin, 'agent')
    assert.equal(agent.turns[0].requests[0].text, '查一下网关日志')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Antigravity 适配器支持数据目录、humanOnly 与空窗口', async () => {
  const { dir } = await fixture()
  try {
    assert.equal(await resolveAntigravityDatabase(dir), join(dir, 'conversation_summaries.db'))
    const window = { start: at('2026-11-19T16:00:00.000Z'), end: at('2026-11-20T16:00:00.000Z') }
    const out = await collectAntigravityRange({ root: dir, ...window, humanOnly: true })
    assert.deepEqual(out.sessions.map((session) => session.id), ['antigravity:c1'])

    const empty = await collectAntigravityRange({ root: dir, start: at('2026-11-01T00:00:00.000Z'), end: at('2026-11-02T00:00:00.000Z') })
    assert.deepEqual(empty.sessions, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有 FTS 正文时退回 preview，缺少时间则跳过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antigravity-preview-'))
  try {
    const dbFile = join(dir, 'conversation_summaries.db')
    const db = new DatabaseSync(dbFile)
    db.exec(SUMMARIES_DDL)
    const insert = db.prepare(`INSERT INTO conversation_summaries
      (conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time)
      VALUES (?, ?, ?, ?, ?, ?)`)
    insert.run('p1', '只索引了主题', '看看这个报错', '2026-11-20T03:00:00Z', '["file:///work/agy"]', '2026-11-20T03:00:00Z')
    insert.run('p2', '没有时间', '无法定位', '', '["file:///work/agy"]', '')
    db.close()

    const window = { start: at('2026-11-19T16:00:00.000Z'), end: at('2026-11-20T16:00:00.000Z') }
    const out = await collectAntigravityRange({ root: dbFile, ...window })
    assert.deepEqual(out.sessions.map((session) => session.id), ['antigravity:p1'])
    assert.equal(out.sessions[0].turns[0].requests[0].text, '看看这个报错')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('找不到 Antigravity 索引库时给出可读的失败原因', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antigravity-empty-'))
  try {
    assert.equal(await resolveAntigravityDatabase(dir), null)
    const out = await collectAntigravityRange({ root: dir, start: 0, end: DAY })
    assert.deepEqual(out.sessions, [])
    assert.match(out.unreadable[0].message, /conversation_summaries\.db/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
