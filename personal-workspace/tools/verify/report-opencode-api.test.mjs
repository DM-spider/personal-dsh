import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'

/**
 * 端到端：报告插件以 OpenCode 的 SQLite 库为来源生成日报。
 * 不启动宿主、不调用模型：没有可用模型时退回本地渲染，正好断言会话内容进了稿子。
 */
test('report route reads an OpenCode database source end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-opencode-'))
  try {
    const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
    for (const file of ['index.js', 'interaction-review.js', 'project-scope.js', 'ref-docs.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'antigravity-source.js', 'sync-source.js', 'sync-git.js']) {
      await copyFile(join(source, file), join(dir, file))
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')

    const projectDir = join(dir, 'projects', 'water-loss-agent')
    await mkdir(projectDir, { recursive: true })
    const dataDir = join(dir, 'opencode-data')
    await mkdir(dataDir, { recursive: true })
    const dbFile = join(dataDir, 'opencode.db')
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `)
    db.prepare('INSERT INTO session_v2 (id, parent_id, directory, title) VALUES (?, ?, ?, ?)').run('ses_1', null, projectDir, '核对产销差口径')
    const message = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
    const m1 = Date.parse('2026-11-18T02:00:00.000Z')
    const m2 = Date.parse('2026-11-18T02:03:00.000Z')
    const m3 = Date.parse('2026-11-18T02:04:00.000Z')
    message.run('msg_u1', 'ses_1', 'user', 1, m1, JSON.stringify({ time: { created: m1 }, text: '把产销差口径核对一遍' }))
    message.run('msg_a1', 'ses_1', 'assistant', 2, m2, JSON.stringify({
      time: { created: m2 },
      content: [{ type: 'text', text: '口径与财务表一致。' }],
      finish: 'stop',
    }))
    message.run('msg_i1', 'ses_1', 'idle', 3, m3, JSON.stringify({ time: { created: m3 }, outcome: 'succeeded' }))
    db.close()

    await mkdir(join(dir, '.report'))
    await writeFile(join(dir, '.report', 'config.json'), JSON.stringify({
      sources: [{ kind: 'dsh' }, { kind: 'opencode', path: dataDir }],
      outputs: [join(dir, 'reports')],
      projects: [],
      projectRoots: { work: [dirname(projectDir)], study: [] },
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

    // 只给数据目录也能识别出 OpenCode。
    const config = await request('/report/config', { sources: [{ kind: 'dsh' }, { path: dataDir }] })
    assert.equal(config.status, 200, JSON.stringify(config.body))
    const opencode = config.body.sources.find(row => row.path === dataDir)
    assert.equal(opencode.kind, 'opencode')

    const status = await request('/report/status?scope=work&period=daily&key=2026-11-18')
    assert.equal(status.body.config.sources.find(row => row.kind === 'opencode').readable, true)

    const generated = await request('/report/generate', { scope: 'work', period: 'daily', key: '2026-11-18' })
    assert.equal(generated.body.ok, true, JSON.stringify(generated.body))
    assert.equal(generated.body.meta.counts.opencode, 1)
    assert.deepEqual(generated.body.meta.unreadable, [])
    assert.equal(generated.body.meta.sourceErrors.length, 0)
    assert.equal(generated.body.meta.model.fallback, true)
    assert.match(generated.body.text, /把产销差口径核对一遍/)
    assert.match(generated.body.text, /water-loss-agent/)

    const saved = await readFile(join(dir, 'reports', 'work', 'daily', '2026-11-18', '2026-11-18_日报.md'), 'utf8')
    assert.match(saved, /口径与财务表一致/)
    const detected = await request('/report/status?scope=work&period=daily&key=2026-11-18')
    assert.deepEqual(detected.body.config.namingProjects.map(project => project.sourceName), ['water-loss-agent'])
    const rename = await request('/report/config', { reportNames: { 'folder:water-loss-agent': '漏损智能体' } })
    assert.equal(rename.status, 200)
    const weekly = await request('/report/generate', { scope: 'work', period: 'weekly', key: '2026-W47' })
    assert.equal(weekly.body.ok, true, JSON.stringify(weekly.body))
    assert.match(weekly.body.text, /^### 漏损智能体：/m)
    assert.match(weekly.body.text, /口径与财务表一致/)
    assert.doesNotMatch(weekly.body.text, /^### water-loss-agent/m)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
