import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

/**
 * 端到端：报告插件以 Alma 的 SQLite 库为来源，生成一份日报。
 * 不启动宿主、不调用模型：每天没有可用模型时会退回本地渲染，正好能断言会话内容真的进了稿子。
 */
test('report route reads an Alma database source end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-alma-'))
  try {
    const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
    for (const file of ['index.js', 'interaction-review.js', 'project-scope.js', 'ref-docs.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'antigravity-source.js', 'sync-source.js', 'sync-git.js']) {
      await copyFile(join(source, file), join(dir, file))
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')

    const projectDir = join(dir, 'projects', 'water-loss-agent')
    await mkdir(projectDir, { recursive: true })
    const dbFile = join(dir, 'alma-data', 'chat_threads.db')
    await mkdir(join(dir, 'alma-data'), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT);
      CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT, workspace_id TEXT, parent_thread_id TEXT, metadata TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, slot_id TEXT, message TEXT, timestamp TEXT);
    `)
    db.prepare('INSERT INTO workspaces (id, path) VALUES (?, ?)').run('w1', projectDir)
    db.prepare('INSERT INTO chat_threads (id, title, workspace_id, parent_thread_id, metadata) VALUES (?, ?, ?, ?, ?)')
      .run('t1', '漏损口径调整', 'w1', null, JSON.stringify({ activePath: ['u1', 'a1'] }))
    const insert = db.prepare('INSERT INTO chat_messages (id, thread_id, slot_id, message, timestamp) VALUES (?, ?, ?, ?, ?)')
    insert.run('m1', 't1', 'u1', JSON.stringify({ role: 'user', parts: [{ type: 'text', text: '把日报里的漏损口径改掉' }] }), '2026-11-18T02:00:00.000Z')
    insert.run('m2', 't1', 'a1', JSON.stringify({ role: 'assistant', parts: [
      { type: 'text', text: '口径已经改成产销差。' },
      { type: 'tool-Write', toolCallId: 'c1', state: 'output-available', input: { file_path: join(projectDir, 'report.md') } },
    ] }), '2026-11-18T02:05:00.000Z')
    db.close()

    await mkdir(join(dir, '.report'))
    await writeFile(join(dir, '.report', 'config.json'), JSON.stringify({
      sources: [{ kind: 'dsh' }, { kind: 'alma', path: dbFile }],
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

    // 只给路径也能识别出 Alma，说明面板里直接填写库文件可用。
    const config = await request('/report/config', { sources: [{ kind: 'dsh' }, { path: dbFile }] })
    assert.equal(config.status, 200, JSON.stringify(config.body))
    const alma = config.body.sources.find(row => row.path === dbFile)
    assert.equal(alma.kind, 'alma')
    assert.equal(alma.label, '')

    const status = await request('/report/status?scope=work&period=daily&key=2026-11-18')
    assert.equal(status.body.config.sources.find(row => row.kind === 'alma').readable, true)

    const generated = await request('/report/generate', { scope: 'work', period: 'daily', key: '2026-11-18' })
    assert.equal(generated.body.ok, true, JSON.stringify(generated.body))
    assert.equal(generated.body.meta.counts.alma, 1)
    assert.deepEqual(generated.body.meta.unreadable, [])
    assert.equal(generated.body.meta.sourceErrors.length, 0)
    assert.equal(generated.body.meta.model.fallback, true)
    assert.match(generated.body.text, /把日报里的漏损口径改掉/)
    assert.match(generated.body.text, /water-loss-agent/)

    const saved = await readFile(join(dir, 'reports', 'work', 'daily', '2026-11-18', '2026-11-18_日报.md'), 'utf8')
    assert.match(saved, /把日报里的漏损口径改掉/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
