import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// Exercise the production text helpers without starting the plugin or loading personal data.
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const helpers = ['clip', 'stripDailyHeading', 'summarizeDailySections', 'normalizeMarkdown', 'annotationInput']
const definitions = helpers.map((name) => {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start)
  return source.slice(start, end)
}).join('\n')
const summarize = runInNewContext(`${definitions}\nsummarizeDailySections`)
const normalize = runInNewContext(`${definitions}\nnormalizeMarkdown`)
const annotationInput = runInNewContext(`${definitions}\nannotationInput`)

test('current annotations become bounded generation notes without placeholders', () => {
  const notes = annotationInput([
    { quote: '第一段原句\n第二段原句', note: '这里写清楚做了什么\nxxxx' },
    { quote: '', note: '整篇再聚焦结果' },
    { quote: '旧原句', note: '   ' },
  ])
  assert.match(notes, /原句：第一段原句 第二段原句\n {2}意见：这里写清楚做了什么/)
  assert.match(notes, /针对：整篇\n {2}意见：整篇再聚焦结果/)
  assert.doesNotMatch(notes, /xxxx|旧原句/)
  assert.ok(annotationInput([{ quote: 'x', note: '很长'.repeat(1000) }]).length < 700)
})

test('weekly and monthly digest retain feedback after a long task section', () => {
  const text = '# 工作日报\n\n> 日期和来源\n\n## 今天做了什么\n- ' + '工作进展'.repeat(600)
    + '\n\n## 未完成事项\n- 等待验收\n\n## 问题与建议\n- 验收口径不明确导致返工 下次先约定验收条件'
  for (const cap of [500, 1200]) {
    const digest = summarize(text, cap)
    assert.ok(digest.length <= cap)
    assert.match(digest, /## 今天做了什么\n/)
    assert.match(digest, /## 未完成事项\n- 等待验收/)
    assert.match(digest, /## 问题与建议\n- 验收口径/)
    assert.doesNotMatch(digest, /日期和来源/)
  }
})

test('legacy daily sections and study suggestions remain available to summaries', () => {
  for (const last of ['建议', '问题与不足', '还没弄懂']) {
    const digest = summarize('## 今天学了什么\n' + '学习记录'.repeat(500) + `\n## ${last}\n- 需要进一步查证`, 500)
    assert.match(digest, new RegExp(`## ${last}\\n- 需要进一步查证`))
  }
})

test('short reports preserve Markdown and unstructured legacy reports remain bounded', () => {
  const short = '## 今天做了什么\n- 完成验证\n\n## 问题与建议\n- 先确认输入'
  assert.equal(summarize(short, 500), short.replace(/\n{2,}/g, '\n'))
  assert.ok(summarize('旧稿'.repeat(500), 500).length <= 501)
})

test('report chapters and project headings normalize without numbers', () => {
  const result = normalize('# 模型重复的报告标题\n### 一、今天做了什么\n#### 8. 项目甲\n* 完成初稿\n## 9. 项目乙\n+ 完成验证\n**二、未完成事项**\n#### 5. 项目丙\n• 等待验收\n## 问题与建议\n- 提前确认验收条件')
  assert.match(result, /^## 今天做了什么\n\n### 项目甲\n\n- 完成初稿/)
  assert.match(result, /### 项目乙\n\n- 完成验证/)
  assert.match(result, /## 未完成事项\n\n### 项目丙/)
  assert.doesNotMatch(result, /模型重复|####|^\* /m)
  assert.equal(normalize(result), result, 'normalization must be stable when applied again')
})

test('span projects carry a short summary in the heading and numbered work', () => {
  const result = normalize('## 项目进展\n### 1. 漏损智能体：售前3页、评测优化、逆向复刻\n1. 售前方案新增3页：新增统一入口、夜间异常处置和分角色价值三页，原稿逐页比对一致。\n2. 漏损评测台优化：完成结果对比和过程评测改造。', false)
  assert.match(result, /^## 项目进展\n\n### 漏损智能体：售前3页、评测优化、逆向复刻\n\n1\. 售前方案新增3页：/)
  assert.match(result, /\n2\. 漏损评测台优化：/)
  assert.doesNotMatch(result, /### 1\./)
})

test('daily and study headings use the same unnumbered project template', () => {
  const work = normalize('## 今天做了什么\n### 1. 外业工单：权限手册、业务测试\n1. 权限手册：整理两份权限说明。\n2. 业务测试：交业务验证配置。')
  assert.match(work, /## 今天做了什么\n\n### 外业工单：权限手册、业务测试\n\n1\. 权限手册：/)
  assert.doesNotMatch(work, /### 1\./)
  const study = normalize('## 掌握情况\n### 1. 检索增强：概念与练习\n1. 掌握：理解检索流程。\n2. 产出：完成练习。')
  assert.match(study, /## 掌握情况\n\n### 检索增强：概念与练习\n\n1\. 掌握：/)
})

test('step numbering is sequential and a new chapter starts a new list', () => {
  const result = normalize('## 建议\n3、先固定样本\n7）再检查结果\n## 未完成事项\n8. 确认验收')
  assert.match(result, /1\. 先固定样本\n2\. 再检查结果/)
  assert.match(result, /## 未完成事项\n\n1\. 确认验收/)
})

test('code blocks retain source markers indentation and blank lines', () => {
  const code = '```md\n## 标题示例\n* 保留符号\n\n\n  9. 保留序号\n```'
  const result = normalize('## 建议\n\n' + code)
  assert.ok(result.includes(code))
})

test('nested steps keep independent numbering at each indentation level', () => {
  const result = normalize('## 建议\n8. 准备\n  3. 选样本\n  9. 查权限\n6. 执行')
  assert.match(result, /1\. 准备\n  1\. 选样本\n  2\. 查权限\n2\. 执行/)
})
