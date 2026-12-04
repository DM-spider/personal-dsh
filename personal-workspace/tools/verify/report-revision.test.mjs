import assert from 'node:assert/strict'
import test from 'node:test'
import * as fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'

// 使用真实文件和生产读写流程，只替换模型及期间校验，不访问用户报告。
const source = await fs.readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const names = ['dayOf', 'dayStart', 'shanghaiDate', 'isoWeekOf', 'weekStart', 'monthStart', 'spanLabel', 'periodKey', 'periodRange', 'reportDraftName', 'loadJson', 'saveJson', 'reportDir', 'listDrafts', 'pickDraftName', 'readDraftMeta', 'withReportWrite', 'writeReport', 'writeCurrentReport', 'inheritedReportMeta', 'writeReportUnlocked', 'currentDraft', 'annotationFile', 'emptyAnnotations', 'normalizeForMatch', 'loadAnnotationFile', 'updateAnnotationFile', 'writeModificationNotes', 'readAnnotations', 'annotationBelongsTo', 'normalizeNote', 'annotationPayload', 'annotationTarget', 'createAnnotation', 'createAnnotationUnlocked', 'replaceReportText', 'editAnnotation', 'removeAnnotation', 'annotationInput', 'cleanModelText', 'reviseReport', 'saveDraft', 'saveDraftUnlocked', 'finalize', 'finalizeUnlocked']
const definitions = names.map(name => {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`))
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, name)
  return source.slice(start, end)
}).join('\n')
const initial = '# 周报\n\n## 本周工作\n### 项目甲：已完成\n1. 原文事项。\n\n## 下周计划\n暂无明确计划。\n'
const revised = initial.replace('原文事项', '修订事项')

async function fixture(t) {
  const base = new URL('../../../.fixtures/report-revision-', import.meta.url)
  const dir = await fs.mkdtemp(decodeURIComponent(base.pathname).replace(/^\/([A-Za-z]:)/, '$1'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let model = async () => ({ text: revised })
  let failPath = null
  const calls = []
  const context = {
    ...fs, existsSync, dirname, join, randomBytes,
    DAY: 86_400_000, SHANGHAI_OFFSET: 8 * 60 * 60 * 1000, WEEKDAYS: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
    dayFormat: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }),
    rename: async (from, to) => {
      if (failPath && to.endsWith(failPath)) { failPath = null; throw new Error('mock-write-failure') }
      return fs.rename(from, to)
    },
    sha256: text => createHash('sha256').update(text).digest('hex'),
    ANNOTATION_LIMIT: 200, ANNOTATION_NOTE_LIMIT: 2000, ANNOTATION_QUOTE_LIMIT: 600, ANNOTATION_BLOCK_LIMIT: 800,
    pickPeriod: value => value, pickScope: value => value, pickKey: (_period, value) => value,
    callModelWithRetry: async (...args) => { calls.push(args); return model(...args) },
  }
  const api = runInNewContext(`let annotationWriteQueue = Promise.resolve(); let reportWriteQueue = Promise.resolve();\n${definitions}\n({${names.join(',')}})`, context)
  const cfg = { reportAuthor: '李锦锐', outputs: [join(dir, 'primary'), join(dir, 'copy')] }
  const target = { scope: 'work', period: 'weekly', key: '2026-W45' }
  const args = [cfg, target.scope, target.period, target.key]
  await api.writeReport(...args, initial, { generatedAt: new Date().toISOString() })
  const draft = () => api.currentDraft(...args)
  const annotations = () => api.readAnnotations(...args)
  const add = async (note = '改为修订事项', kind = 'inline') => api.createAnnotation(cfg, { ...target, sha: (await draft()).sha, kind, quote: '原文事项', note })
  const revise = async () => api.reviseReport({}, cfg, { ...target, sha: (await draft()).sha })
  return { api, cfg, args, target, calls, draft, annotations, add, revise, setModel: fn => { model = fn }, failWrite: suffix => { failPath = suffix } }
}

test('weekly filenames use the workweek dates and author, including year boundaries', async t => {
  const f = await fixture(t)
  assert.equal((await f.draft()).name, '2026-11-02_2026-11-06_周报_李锦锐.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'weekly', '2026-W01'), '2025-12-29_2026-01-02_周报_李锦锐.md')
  assert.equal(f.api.reportDraftName({ reportAuthor: 'A/B' }, 'weekly', '2026-W45'), '2026-11-02_2026-11-06_周报_A_B.md')
  assert.equal(f.api.reportDraftName({}, 'weekly', '2026-W45'), '2026-11-02_2026-11-06_周报.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'daily', '2026-11-02'), '2026-11-02_日报.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'monthly', '2026-11'), '2026-11_月报.md')
  await f.api.writeReport(...f.args, revised, {})
  assert.equal((await f.draft()).name, '2026-11-02_2026-11-06_周报_李锦锐.md')
  assert.equal((await f.draft()).drafts.length, 1)
})

test('daily and monthly names retain date separators, revision identity and manual edits', async t => {
  const f = await fixture(t)
  for (const [period, key, name] of [
    ['daily', '2026-11-14', '2026-11-14_日报.md'],
    ['monthly', '2026-11', '2026-11_月报.md'],
  ]) {
    const target = { scope: 'work', period, key }
    const args = [f.cfg, target.scope, period, key]
    await f.api.writeReport(...args, initial, {})
    const first = await f.api.currentDraft(...args)
    assert.equal(first.name, name)
    await f.api.createAnnotation(f.cfg, { ...target, sha: first.sha, kind: 'overall', note: '补充结果' })
    assert.ok((await f.api.reviseReport({}, f.cfg, { ...target, sha: first.sha })).ok)
    const updated = await f.api.currentDraft(...args)
    assert.equal(updated.name, name)
    assert.equal(updated.reportId, first.reportId)
    await fs.writeFile(join(first.dir, name), '手工修改后的报告')
    await f.api.writeReport(...args, initial, {})
    assert.equal((await f.api.currentDraft(...args)).name, name.slice(0, -3) + '-1.md')
    assert.equal(await fs.readFile(join(first.dir, name), 'utf8'), '手工修改后的报告')
    const numbered = await f.api.currentDraft(...args)
    await f.api.writeReport(...args, revised, {})
    await f.api.writeReport(...args, initial, {})
    assert.equal((await f.api.currentDraft(...args)).name, numbered.name, 'regenerating an untouched numbered report retains its filename')
    assert.equal((await f.api.currentDraft(...args)).drafts.length, 2)
    await fs.writeFile(join(first.dir, numbered.name), '再次手工修改')
    await f.api.writeReport(...args, revised, {})
    assert.equal((await f.api.currentDraft(...args)).name, name.slice(0, -3) + '-2.md')
    assert.equal(await fs.readFile(join(first.dir, numbered.name), 'utf8'), '再次手工修改')
  }
})

test('revision edits one report, retains applied notes, and subsequent rounds only use pending notes', async t => {
  const f = await fixture(t)
  const note = await f.add()
  await f.add('只保留真实安排', 'overall')
  const before = await f.draft()
  assert.equal((await f.revise()).used, 2)
  assert.equal((await f.draft()).name, before.name)
  assert.equal((await f.draft()).drafts.length, 1)
  assert.equal((await f.draft()).text, revised)
  assert.equal(await fs.readFile(join(f.cfg.outputs[1], 'work/weekly/2026-W45', before.name), 'utf8'), revised)
  assert.equal((await f.annotations()).items.filter(item => item.status === 'resolved').length, 2)
  await f.add('第二轮只修改标题', 'overall')
  await f.revise()
  assert.match(f.calls[1][2], /第二轮只修改标题/)
  assert.doesNotMatch(f.calls[1][2], /只保留真实安排|改为修订事项/)
  assert.equal((await f.draft()).drafts.length, 1)
  await f.api.editAnnotation(f.cfg, { ...f.target, id: note.item.id, status: 'open' })
  assert.equal((await f.annotations()).items.filter(item => item.status === 'open').length, 1)
})

test('modification document records pending comments immediately and deduplicates whole-document context', async t => {
  const f = await fixture(t)
  await f.add('整体精简', 'overall')
  await f.add('保留产出', 'overall')
  const draft = await f.draft()
  const doc = JSON.parse(await fs.readFile(join(draft.dir, 'annotations.json'), 'utf8'))
  assert.equal(Object.keys(doc.contexts).length, 1)
  const exported = await fs.readFile(join(draft.dir, '.review/修改说明.md'), 'utf8')
  assert.match(exported, /待处理/)
  assert.match(exported, /整体精简/)
  assert.match(exported, /保留产出/)
  assert.ok(exported.includes(initial))
})

test('manual edits retain annotations and independent generation isolates even identical text', async t => {
  const f = await fixture(t)
  await f.add()
  await f.api.saveDraft(...f.args, initial + '\n手动补充。\n')
  assert.equal((await f.annotations()).items.length, 1)
  assert.ok((await f.revise()).ok)
  await f.api.writeReport(...f.args, revised, { generatedAt: new Date().toISOString() })
  assert.equal((await f.annotations()).items.length, 0)
  assert.equal((await f.revise()).error, 'no-annotations')
})

test('model failure leaves original text and pending comments unchanged', async t => {
  const f = await fixture(t)
  await f.add()
  f.setModel(async () => { throw new Error('offline') })
  assert.equal((await f.revise()).error, 'revision-failed')
  assert.equal((await f.draft()).text, initial)
  assert.equal((await f.annotations()).items[0].status, 'open')
})

test('concurrent text changes or edited comments reject stale model results', async t => {
  for (const change of ['text', 'comment']) {
    const f = await fixture(t)
    const note = await f.add()
    f.setModel(async () => {
      if (change === 'text') await f.api.saveDraft(...f.args, '# 手动改过的报告\n')
      else await f.api.editAnnotation(f.cfg, { ...f.target, id: note.item.id, note: '新意见' })
      return { text: revised }
    })
    assert.equal((await f.revise()).error, change === 'text' ? 'report-changed' : 'annotations-changed')
    assert.equal((await f.annotations()).items[0].status, 'open')
    assert.notEqual((await f.draft()).text, revised)
  }
})

test('new comments during a revision remain pending for the next round', async t => {
  const f = await fixture(t)
  await f.add()
  f.setModel(async () => { await f.add('新增意见'); return { text: revised } })
  assert.equal((await f.revise()).used, 1)
  assert.equal((await f.annotations()).items.find(item => item.note === '新增意见').status, 'open')
})

test('annotation commit failure rolls back primary and copied report text', async t => {
  const f = await fixture(t)
  await f.add()
  const before = await f.draft()
  f.failWrite('annotations.json')
  await assert.rejects(f.revise(), /mock-write-failure/)
  assert.equal((await f.draft()).text, initial)
  assert.equal((await f.annotations()).items[0].status, 'open')
  assert.equal(await fs.readFile(join(f.cfg.outputs[1], 'work/weekly/2026-W45', before.name), 'utf8'), initial)
})

test('readable export failures report a warning while preserving the original annotation', async t => {
  const f = await fixture(t)
  f.failWrite('修改说明.md')
  const result = await f.add()
  assert.equal(result.ok, true)
  assert.match(result.warning, /导出失败/)
  assert.equal((await f.annotations()).items.length, 1)
  await f.api.editAnnotation(f.cfg, { ...f.target, id: result.item.id, note: '再次编辑' })
  assert.match(await fs.readFile(join((await f.draft()).dir, '.review/修改说明.md'), 'utf8'), /再次编辑/)
})

test('one meta file tracks the current report without borrowing statistics for old drafts', async t => {
  const f = await fixture(t)
  const first = await f.draft()
  await f.add()
  await fs.writeFile(join(first.dir, first.name), initial + '\n手工改动。', 'utf8')
  await f.api.writeReport(...f.args, revised, { generatedAt: new Date().toISOString(), stats: { sessions: 2 } })
  const second = await f.draft()
  assert.equal(second.name, '2026-11-02_2026-11-06_周报_李锦锐-1.md')
  assert.equal(second.meta.stats.sessions, 2)
  assert.equal((await f.api.currentDraft(...f.args, first.name)).meta, null)
  await f.api.writeReport(...f.args, revised, { generatedAt: new Date().toISOString(), stats: { sessions: 3 } })
  assert.equal((await f.draft()).name, second.name)
  assert.equal((await f.draft()).drafts.length, 2, 'untouched numbered draft is overwritten')
  assert.equal((await fs.readFile(join(first.dir, first.name), 'utf8')).endsWith('手工改动。'), true)
  assert.equal((await f.api.currentDraft(...f.args, second.name)).meta.stats.sessions, 3)
  await f.api.finalize(...f.args)
  assert.equal((await f.draft()).meta.final.from, second.name)
  await f.api.writeReport(...f.args, revised, { generatedAt: new Date().toISOString(), stats: { sessions: 4 } })
  const final = await f.api.currentDraft(...f.args, 'final.md')
  assert.equal(final.meta, null)
  assert.equal(final.text, revised)
  assert.equal(existsSync(join(first.dir, '.meta')), false)
  assert.equal((await f.draft()).meta.output, undefined)
})

test('schedule checks the current numbered report rather than an older protected base', async t => {
  const f = await fixture(t)
  const first = await f.draft()
  await fs.writeFile(join(first.dir, first.name), '保护原稿')
  await f.api.writeReport(...f.args, revised, {})
  const numbered = await f.draft()
  const start = source.indexOf('async function tick(')
  const code = source.slice(start, source.indexOf('\n}', start) + 2)
  let skipped
  const tick = runInNewContext(code + '\ntick', {
    join,
    loadConfig: async () => f.cfg,
    loadJson: f.api.loadJson, saveJson: f.api.saveJson,
    stateFile: () => join(first.dir, 'schedule-test.json'),
    reportDir: f.api.reportDir, listDrafts: f.api.listDrafts, currentDraft: f.api.currentDraft,
    runDueTasks: async (_schedules, _state, _now, actions) => { skipped = await actions.hasReport(f.target) },
    runProjectTasks: async () => {},
  })
  await tick({})
  assert.equal(skipped, false, 'untouched current numbered report can refresh')
  await fs.writeFile(join(first.dir, numbered.name), '保护当前稿')
  await tick({})
  assert.equal(skipped, true, 'hand-edited current report is protected')
  await f.api.saveDraft(...f.args, revised)
  await tick({})
  assert.equal(skipped, true, 'explicitly saved edits are protected')
  await f.api.finalize(...f.args)
  await tick({})
  assert.equal(skipped, true, 'final reports are protected')
})

test('a legacy metadata checksum for a newer draft cannot release an edited base draft', async t => {
  const f = await fixture(t)
  const first = await f.draft()
  await fs.writeFile(join(first.dir, 'draft-1.md'), first.text)
  await fs.writeFile(join(first.dir, 'meta.json'), JSON.stringify({ draftSha256: first.sha, stats: { sessions: 5 } }))
  await fs.writeFile(join(first.dir, 'current.json'), JSON.stringify({ current: 'draft-1.md', kind: 'draft' }))
  assert.equal((await f.draft()).meta.stats.sessions, 5)
  const next = await f.api.writeReport(...f.args, revised, { generatedAt: new Date().toISOString() })
  assert.equal(next, '2026-11-02_2026-11-06_周报_李锦锐-1.md')
})
