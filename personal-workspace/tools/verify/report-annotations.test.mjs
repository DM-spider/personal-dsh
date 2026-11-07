import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// 只提取纯函数，不启动插件、不读用户数据。
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const definitions = ['normalizeForMatch', 'anchorStateOf'].map((name) => {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, name + ' must exist')
  return source.slice(start, end)
}).join('\n')
const { normalizeForMatch, anchorStateOf } = runInNewContext(`${definitions}\n({ normalizeForMatch, anchorStateOf })`)

test('normalization strips list markers and collapses whitespace', () => {
  assert.equal(normalizeForMatch('- 完成项目功能\n- 修好登录问题'), '完成项目功能 修好登录问题')
  assert.equal(normalizeForMatch('1. 第一项\n2. 第二项'), '第一项 第二项')
  assert.equal(normalizeForMatch('  多个   空格\t和换行  '), '多个 空格 和换行')
  assert.equal(normalizeForMatch(''), '')
})

test('same draft hash wins regardless of quote text', () => {
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '不存在' }, { sha: 'a', text: '完成' }), 'current')
})

test('a quote that survived regeneration is marked moved', () => {
  const draft = { sha: 'b', text: '# 周报\n\n## 项目进展\n\n- 完成项目功能\n- 修好登录问题' }
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '完成项目功能' }, draft), 'moved')
})

test('block text is the fallback when the exact quote is gone', () => {
  const draft = { sha: 'b', text: '漏损智能体：完成项目功能，另存文件。' }
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '已删掉的原句', blockText: '完成项目功能' }, draft), 'moved')
})

test('a missing quote and block become orphan', () => {
  const draft = { sha: 'b', text: '完全不同的内容' }
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '找不到', blockText: '也找不到' }, draft), 'orphan')
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '找不到' }, { sha: 'b', text: '' }), 'orphan')
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '找不到' }, null), 'orphan')
})

test('quotes keep matching after list markers and line breaks change', () => {
  const draft = { sha: 'b', text: '## 本周重点\n\n* 售前方案新增 3 页内容\n' }
  assert.equal(anchorStateOf({ draftSha: 'a', quote: '售前方案新增\n3 页内容' }, draft), 'moved')
})
