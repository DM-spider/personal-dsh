import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// 只提取纯函数，不启动插件、不读用户数据。
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const definitions = ['normalizeForMatch', 'annotationBelongsTo'].map((name) => {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, name + ' must exist')
  return source.slice(start, end)
}).join('\n')
const { normalizeForMatch, annotationBelongsTo } = runInNewContext(`${definitions}\n({ normalizeForMatch, annotationBelongsTo })`)

test('normalization strips list markers and collapses whitespace', () => {
  assert.equal(normalizeForMatch('- 完成项目功能\n- 修好登录问题'), '完成项目功能 修好登录问题')
  assert.equal(normalizeForMatch('1. 第一项\n2. 第二项'), '第一项 第二项')
  assert.equal(normalizeForMatch('  多个   空格\t和换行  '), '多个 空格 和换行')
  assert.equal(normalizeForMatch(''), '')
})

test('annotation ownership follows report identity through body edits', () => {
  assert.equal(annotationBelongsTo({ reportId: 'report-a', draftSha: 'old' }, { name: 'draft.md', reportId: 'report-a', sha: 'new' }), true)
  assert.equal(annotationBelongsTo({ reportId: 'report-a' }, { name: 'draft.md', reportId: 'report-b' }), false)
})

test('legacy annotations stay with their report and never leak into independent generation', () => {
  assert.equal(annotationBelongsTo({ draftName: 'draft.md' }, { name: 'edit-1.md', reportId: 'draft.md' }), true)
  assert.equal(annotationBelongsTo({ draftName: 'draft.md' }, { name: 'draft.md', reportId: 'new-report' }), false)
  assert.equal(annotationBelongsTo({ draftName: 'draft.md' }, { name: null }), false)
})
