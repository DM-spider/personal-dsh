import assert from 'node:assert/strict'
import test from 'node:test'
import * as fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { inspectAnnotationReferences, loadAnnotationReferences, normalizeReferencePath, readDocumentText } from '../../packages/plugin-daily-report/ref-docs.js'

const execFileAsync = promisify(execFile)

// 使用真实文件和生产读写流程，只替换模型及期间校验，不访问用户报告。
const source = await fs.readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const names = ['dayOf', 'dayStart', 'shanghaiDate', 'isoWeekOf', 'weekStart', 'monthStart', 'spanLabel', 'periodKey', 'periodRange', 'reportDraftName', 'loadJson', 'saveJson', 'reportDir', 'listDrafts', 'pickDraftName', 'readDraftMeta', 'withReportWrite', 'writeReport', 'writeCurrentReport', 'inheritedReportMeta', 'writeReportUnlocked', 'currentDraft', 'annotationFile', 'emptyAnnotations', 'normalizeForMatch', 'loadAnnotationFile', 'updateAnnotationFile', 'writeModificationNotes', 'attachAnnotationRefs', 'readAnnotations', 'annotationBelongsTo', 'normalizeNote', 'normalizeRefPaths', 'annotationPayload', 'annotationTarget', 'createAnnotation', 'createAnnotationUnlocked', 'replaceReportText', 'editAnnotation', 'removeAnnotation', 'annotationInput', 'cleanModelText', 'reviseReport', 'saveDraft', 'saveDraftUnlocked', 'finalize', 'finalizeUnlocked']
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
    inspectAnnotationReferences, loadAnnotationReferences,
    callModelWithRetry: async (...args) => { calls.push(args); return model(...args) },
  }
  const api = runInNewContext(`let annotationWriteQueue = Promise.resolve(); let reportWriteQueue = Promise.resolve();\n${definitions}\n({${names.join(',')}})`, context)
  const cfg = { reportAuthor: '李锦锐', outputs: [join(dir, 'primary'), join(dir, 'copy')] }
  const target = { scope: 'work', period: 'weekly', key: '2026-W45' }
  const args = [cfg, target.scope, target.period, target.key]
  await api.writeReport(...args, initial, { generatedAt: new Date().toISOString() })
  const draft = () => api.currentDraft(...args)
  const annotations = () => api.readAnnotations(...args)
  const add = async (note = '改为修订事项', kind = 'inline', refPaths = []) => api.createAnnotation(cfg, { ...target, sha: (await draft()).sha, kind, quote: '原文事项', note, ...(refPaths.length ? { refPaths } : {}) })
  const revise = async () => api.reviseReport({}, cfg, { ...target, sha: (await draft()).sha })
  return { api, cfg, args, target, calls, draft, annotations, add, revise, setModel: fn => { model = fn }, failWrite: suffix => { failPath = suffix } }
}

test('weekly filenames use the workweek dates and author, including year boundaries', async t => {
  const f = await fixture(t)
  assert.equal((await f.draft()).name, '2026-11-02_2026-11-06_周报_李锦锐.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'weekly', '2026-W01'), '2025-12-29_2026-01-02_周报_李锦锐.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'weekly', '2026-W45', null, 'study'), '2026-11-02_2026-11-08_周报_李锦锐.md')
  assert.equal(f.api.reportDraftName({ reportAuthor: 'A/B' }, 'weekly', '2026-W45'), '2026-11-02_2026-11-06_周报_A_B.md')
  assert.equal(f.api.reportDraftName({}, 'weekly', '2026-W45'), '2026-11-02_2026-11-06_周报.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'daily', '2026-11-02'), '2026-11-02_日报.md')
  assert.equal(f.api.reportDraftName(f.cfg, 'monthly', '2026-11'), '2026-11_月报.md')
  const workRange = f.api.periodRange('weekly', '2026-W45', 'work')
  assert.equal(f.api.dayOf(workRange.start), '2026-11-02')
  assert.equal(f.api.dayOf(workRange.end - 1), '2026-11-06')
  assert.equal(f.api.dayOf(workRange.scanStart), '2026-10-31')
  assert.equal(f.api.dayOf(workRange.scanEnd - 1), '2026-11-06')
  const studyRange = f.api.periodRange('weekly', '2026-W45', 'study')
  assert.equal(f.api.dayOf(studyRange.start), '2026-11-02')
  assert.equal(f.api.dayOf(studyRange.end - 1), '2026-11-08')
  assert.equal(studyRange.scanStart, studyRange.start)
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
  f.setModel(async () => ({ text: revised.replace('# 周报', '# 修订周报') }))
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

function buildMinimalPdf(asciiText) {
  const safe = asciiText.replace(/[()\\]/g, m => '\\' + m)
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET\n`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += obj
  }
  const xrefAt = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

async function createZipArchive(targetZip, entries) {
  const stage = targetZip + '.stage'
  await fs.mkdir(stage, { recursive: true })
  try {
    for (const [rel, content] of Object.entries(entries)) {
      const full = join(stage, rel)
      await fs.mkdir(dirname(full), { recursive: true })
      await fs.writeFile(full, content, 'utf8')
    }
    await execFileAsync('zip', ['-qr', targetZip, '.'], { cwd: stage })
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}

test('normalizeReferencePath handles quoted, escaped and spaced paths', async t => {
  const f = await fixture(t)
  const docDir = join(dirname(f.cfg.outputs[0]), 'My Docs')
  await fs.mkdir(docDir, { recursive: true })
  const mdFile = join(docDir, '2026 会议纪要.md')
  await fs.writeFile(mdFile, '# 评审纪要\n达成共识：下周启动灰度发布。')

  assert.equal(normalizeReferencePath(`"${mdFile}"`), mdFile)
  assert.equal(normalizeReferencePath(mdFile.replace(/ /g, '\\ ')), mdFile)
  const inspected = await inspectAnnotationReferences([`"${mdFile}"`, mdFile])
  assert.equal(inspected.length, 1)
  assert.equal(inspected[0].path, mdFile)
  assert.equal(inspected[0].readable, true)
})

test('annotation refPaths reads multi-format documents (md, html, docx, pptx, xlsx, pdf) and folders', async t => {
  const f = await fixture(t)
  const docsRoot = join(dirname(f.cfg.outputs[0]), '会议资料')
  const subDir = join(docsRoot, '子目录')
  await fs.mkdir(subDir, { recursive: true })
  await fs.mkdir(join(docsRoot, '.git'), { recursive: true })
  await fs.mkdir(join(docsRoot, 'node_modules'), { recursive: true })

  const mdFile = join(docsRoot, '共识纪要.md')
  const htmlFile = join(subDir, '汇报页.html')
  const noExtFile = join(subDir, '备忘录')
  const docxFile = join(docsRoot, '评审结论.docx')
  const pptxFile = join(docsRoot, '方案宣讲.pptx')
  const xlsxFile = join(docsRoot, '排期表.xlsx')
  const xmindFile = join(docsRoot, '需求梳理.xmind')
  const pdfFile = join(docsRoot, 'milestone.pdf')

  await fs.writeFile(mdFile, '## 会议共识\n1. 统一按主干分支发布。')
  await fs.writeFile(htmlFile, '<html><body><h1>评审页</h1><p>确认下周三上线</p><script>bad()</script></body></html>')
  await fs.writeFile(noExtFile, '无扩展名纯文本纪要：完成数据核对。')
  await fs.writeFile(join(docsRoot, '.git', 'HEAD'), 'ref: refs/heads/main')
  await fs.writeFile(join(docsRoot, 'node_modules', 'pkg.md'), '不应该被读到')
  await fs.writeFile(join(docsRoot, 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  await fs.writeFile(pdfFile, buildMinimalPdf('Weekly Milestone Confirmed'))

  await createZipArchive(docxFile, {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>漏损项目达成口径共识</w:t></w:r></w:p></w:body></w:document>',
  })
  await createZipArchive(pptxFile, {
    'ppt/slides/slide1.xml': '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>核心里程碑汇报</a:t></a:r></a:p></p:sld>',
    'ppt/notesSlides/notesSlide1.xml': '<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>下周跟进现场联调</a:t></a:r></a:p></p:notes>',
  })
  await createZipArchive(xlsxFile, {
    'xl/sharedStrings.xml': '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>任务项</t></si><si><t>水压模型验收</t></si></sst>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="排期" sheetId="1"/></sheets></workbook>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>',
  })
  await createZipArchive(xmindFile, {
    'content.json': JSON.stringify([{ title: '光明数据治理', rootTopic: { title: '水量溯源', children: { attached: [{ title: '营收数据回写' }] } } }]),
  })

  assert.match(await readDocumentText(docxFile), /漏损项目达成口径共识/)
  assert.match(await readDocumentText(pptxFile), /核心里程碑汇报[\s\S]*下周跟进现场联调/)
  assert.match(await readDocumentText(xlsxFile), /排期[\s\S]*任务项\t水压模型验收/)
  assert.match(await readDocumentText(xmindFile), /水量溯源[\s\S]*营收数据回写/)
  assert.match(await readDocumentText(htmlFile), /确认下周三上线/)
  assert.doesNotMatch(await readDocumentText(htmlFile), /bad\(\)/)
  assert.match(await readDocumentText(noExtFile), /完成数据核对/)
  if (process.platform === 'darwin') {
    assert.match(await readDocumentText(pdfFile), /Weekly Milestone Confirmed/)
  }

  // 通过 refPaths 引用整个目录 + 单独再引用一次其中文件，验证去重与模型输入注入。
  await f.add('请参考资料补全本周进展与下周计划', 'overall', [docsRoot])
  await f.add('核对主干发布结论，不要遗漏', 'inline', [mdFile])
  const outcome = await f.revise()
  assert.equal(outcome.ok, true)
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0][1], /referenceDocs/)
  const sent = JSON.parse(f.calls[0][2])
  assert.ok(Array.isArray(sent.referenceDocs) && sent.referenceDocs.length >= 6)
  assert.match(sent.comments, /关联参考文档：D1/)
  const joined = sent.referenceDocs.map(doc => doc.content).join('\n')
  assert.match(joined, /统一按主干分支发布/)
  assert.match(joined, /漏损项目达成口径共识/)
  assert.match(joined, /核心里程碑汇报/)
  assert.match(joined, /水压模型验收/)
  assert.doesNotMatch(joined, /不应该被读到/)
})

test('annotation refPaths rejects missing, binary, or empty-folder targets without calling model', async t => {
  const f = await fixture(t)
  const base = dirname(f.cfg.outputs[0])
  const emptyDir = join(base, '空目录')
  const binFile = join(base, 'image.png')
  await fs.mkdir(emptyDir, { recursive: true })
  await fs.writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

  const missingNote = await f.add('参考补充', 'inline', [join(base, '不存在的纪要.md')])
  const missingResult = await f.revise()
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.error, 'ref-doc-not-found')
  assert.equal(f.calls.length, 0)
  await f.api.removeAnnotation(f.cfg, { ...f.target, id: missingNote.item.id })

  const binNote = await f.add('参考补充', 'inline', [binFile])
  const binResult = await f.revise()
  assert.equal(binResult.ok, false)
  assert.equal(binResult.error, 'ref-doc-unreadable')
  assert.equal(f.calls.length, 0)
  await f.api.removeAnnotation(f.cfg, { ...f.target, id: binNote.item.id })

  await f.add('参考补充', 'inline', [emptyDir])
  const emptyResult = await f.revise()
  assert.equal(emptyResult.ok, false)
  assert.equal(emptyResult.error, 'ref-doc-empty')
  assert.equal(f.calls.length, 0)
  assert.equal((await f.draft()).text, initial)
})

test('revise rejects no-op model output and returns reference metadata', async t => {
  const f = await fixture(t)
  const docDir = join(dirname(f.cfg.outputs[0]), '纪要目录')
  await fs.mkdir(docDir, { recursive: true })
  await fs.writeFile(join(docDir, 'a.md'), '评审达成一致：下周推进联调。')
  await fs.writeFile(join(docDir, 'b.txt'), '补充接口验收标准。')

  const created = await f.add('补充会议共识', 'inline', [docDir])
  assert.equal(created.item.refs.length, 1)
  assert.equal(created.item.refs[0].kind, 'dir')
  assert.equal(created.item.refs[0].count, 2)
  assert.equal(created.item.refs[0].readable, true)
  assert.deepEqual(created.item.refs[0].files.map(file => file.name).sort(), ['a.md', 'b.txt'])

  // 模型原封不动退回原文时，不误标为已处理。
  f.setModel(async () => ({ text: initial }))
  const noop = await f.revise()
  assert.equal(noop.ok, false)
  assert.equal(noop.error, 'no-change')
  assert.equal((await f.annotations()).items[0].status, 'open')

  // 正常修订后返回 usedRefs 并更新正文与批注状态。
  f.setModel(async () => ({ text: revised }))
  const applied = await f.revise()
  assert.equal(applied.ok, true)
  assert.equal(applied.usedRefs.length, 2)
  assert.equal((await f.draft()).text, revised)
  assert.equal((await f.annotations()).items[0].status, 'resolved')
})

test('annotation dedicated refPaths works without @ prefix across create, edit, notes export and revise', async t => {
  const f = await fixture(t)
  const docDir = join(dirname(f.cfg.outputs[0]), '独立路径测试')
  await fs.mkdir(docDir, { recursive: true })
  const f1 = join(docDir, '纪要一.md')
  const f2 = join(docDir, '纪要二.txt')
  await fs.writeFile(f1, '达成共识：推进应急监测上报优化。')
  await fs.writeFile(f2, '下周计划：完成台账主键对齐。')

  const cur = await f.draft()
  const created = await f.api.createAnnotation(f.cfg, {
    ...f.target,
    sha: cur.sha,
    kind: 'inline',
    quote: '原文事项',
    note: '请结合参考文档补全内容',
    refPaths: [docDir],
  })
  assert.equal(created.ok, true)
  assert.equal(created.item.refs.length, 1)
  assert.equal(created.item.refs[0].kind, 'dir')
  assert.equal(created.item.refs[0].count, 2)

  // 从目录中只选其中一篇并写回 refPaths，不污染 note 正文。
  const edited = await f.api.editAnnotation(f.cfg, {
    ...f.target,
    id: created.item.id,
    refPaths: [f1],
  })
  assert.equal(edited.ok, true)
  assert.equal(edited.item.note, '请结合参考文档补全内容')
  assert.deepEqual([...edited.item.refPaths], [f1])
  assert.equal(edited.item.refs.length, 1)
  assert.equal(edited.item.refs[0].name, '纪要一.md')

  const modNotes = await fs.readFile(join(cur.dir, '.review/修改说明.md'), 'utf8')
  assert.match(modNotes, /参考路径：/)
  assert.ok(modNotes.includes(f1))

  const res = await f.revise()
  assert.equal(res.ok, true)
  assert.equal(res.usedRefs.length, 1)
  const sent = JSON.parse(f.calls[0][2])
  assert.match(sent.referenceDocs[0].content, /推进应急监测上报优化/)
  assert.doesNotMatch(sent.referenceDocs[0].content, /台账主键对齐/)
})
