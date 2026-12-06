import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

/**
 * 端到端：报告插件以 Antigravity 的索引库为来源生成日报。
 * 不启动宿主、不调用模型：没有可用模型时退回本地渲染，正好断言会话内容进了稿子。
 */
test('report route reads an Antigravity database source end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-antigravity-'))
  try {
    const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
    for (const file of ['index.js', 'interaction-review.js', 'project-scope.js', 'ref-docs.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'antigravity-source.js', 'sync-source.js', 'sync-git.js']) {
      await copyFile(join(source, file), join(dir, file))
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')

    const projectDir = join(dir, 'projects', 'water-loss-agent')
    await mkdir(projectDir, { recursive: true })
    const dataDir = join(dir, 'antigravity-data')
    await mkdir(dataDir, { recursive: true })
    const dbFile = join(dataDir, 'conversation_summaries.db')
    const db = new DatabaseSync(dbFile)
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
      step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', project_id text NOT NULL DEFAULT '',
      agent_name text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0, battle_id text NOT NULL DEFAULT '', winning_conversation_id text NOT NULL DEFAULT '',
      not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL, last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT '', raw_summary blob, group_id text NOT NULL DEFAULT ''
    )`)
    db.exec(`CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED,
      user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED,
      title, workspace, project, user_body, agent_body,
      tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3'
    )`)
    db.prepare(`INSERT INTO conversation_summaries
      (conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run('c1', '核对产销差口径', '把口径核对一遍', '2026-11-18T03:00:00Z', JSON.stringify(['file://' + projectDir]), '2026-11-18T03:00:00Z')
    db.prepare(`INSERT INTO conversations_fts
      (conversation_id, chunk_index, last_step_created_at, title, user_body, agent_body)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run('c1', 0, '2026-11-18T02:00:00Z', '核对产销差口径', '把产销差口径核对一遍', '口径与财务表一致。')
    db.close()

    await mkdir(join(dir, '.report'))
    await writeFile(join(dir, '.report', 'config.json'), JSON.stringify({
      sources: [{ kind: 'dsh' }, { kind: 'antigravity', path: dataDir }],
      outputs: [join(dir, 'reports')],
      projects: [],
      projectRoots: { work: [projectDir], study: [] },
      schedule: { enabled: false, cron: '0 22 * * *' },
      schedules: {},
      migrated: true,
      scopesMigrated: true,
    }))

    const { apply } = await import(pathToFileURL(join(dir, 'index.js')).href)
    const routes = new Map()
    apply({
      sessionQuery: { listSessions: async () => [] },
      webServer: { register: definition => { routes.set(definition.path, definition.handler); return () => {} } },
      effect(setup, name) { if (!name.endsWith('.scheduler')) setup() },
    }, { dataRoot: join(dir, 'data'), root: join(dir, 'reports') })

    const request = async (url, body) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      req.url = url
      req.method = body === undefined ? 'GET' : 'POST'
      const result = {}
      await routes.get(url.split('?')[0])(req, { writeHead(code) { result.status = code }, end(text) { result.body = text ? JSON.parse(text) : null } })
      return result
    }

    // 只给数据目录也能识别出 Antigravity。
    const config = await request('/report/config', { sources: [{ kind: 'dsh' }, { path: dataDir }] })
    assert.equal(config.status, 200, JSON.stringify(config.body))
    const antigravity = config.body.sources.find(row => row.path === dataDir)
    assert.equal(antigravity.kind, 'antigravity')

    const status = await request('/report/status?scope=work&period=daily&key=2026-11-18')
    assert.equal(status.body.config.sources.find(row => row.kind === 'antigravity').readable, true)

    const generated = await request('/report/generate', { scope: 'work', period: 'daily', key: '2026-11-18' })
    assert.equal(generated.body.ok, true, JSON.stringify(generated.body))
    assert.equal(generated.body.meta.counts.antigravity, 1)
    assert.deepEqual(generated.body.meta.unreadable, [])
    assert.equal(generated.body.meta.sourceErrors.length, 0)
    assert.equal(generated.body.meta.model.fallback, true)
    assert.match(generated.body.text, /把产销差口径核对一遍/)
    assert.match(generated.body.text, /water-loss-agent/)

    const saved = await readFile(join(dir, 'reports', 'work', 'daily', '2026-11-18', '2026-11-18_日报.md'), 'utf8')
    assert.match(saved, /口径与财务表一致/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
