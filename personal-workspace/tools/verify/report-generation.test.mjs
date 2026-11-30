import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// 执行生产生成入口，替换模型与存储边界，不启动宿主或读取真实会话。
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const promptStart = source.indexOf('function reportHeadings(')
const promptEnd = source.indexOf('async function callModel(', promptStart)
const prompts = source.slice(promptStart, promptEnd)
const names = ['clip', 'stripDailyHeading', 'splitReportSections', 'dailyContent', 'summarizeDailySections', 'normalizeMarkdown', 'formatDailyProjects', 'formatReportBody', 'formatWeeklyWork', 'weeklySectionKind', 'stripListMarker', 'parseWeeklyProject', 'parseWeeklyProjects', 'weeklyProjectText', 'splitPlanLabel', 'parseWeeklyPlans', 'weeklyPlanText', 'emptyDailySections', 'cleanModelText', 'buildDailyDigest', 'buildSpanInput', 'aggregateDailies', 'cnDateText', 'weeklyPeriodText', 'clockStamp', 'headerOf', 'renderDaily', 'baseName', 'composeDaily', 'composeSpan']
const definitions = names.map(name => {
  const start = source.indexOf((['composeDaily', 'composeSpan'].includes(name) ? 'async ' : '') + `function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, name)
  return source.slice(start, end)
}).join('\n')
const expected = {
  work: { daily: [], weekly: ['一、本周工作与进展', '二、下周计划'], monthly: ['本月工作', '下月计划'] },
  study: { daily: [], weekly: ['本周工作', '下周计划'], monthly: ['本月工作', '下月计划'] },
}
const range = { start: 1, end: 2 }
const sessions = [{ id: 'session-1', project: '个人工作台', title: '调整报告', source: 'codex', stats: { turns: 1 }, products: [{ path: 'D:\\Demo\\报告规则.md' }],
  turns: [{ requests: [{ text: '统一报告结构' }], results: [{ text: '已完成规则修改。' }], errors: [], endKind: 'completed', startedAt: 1 }],
}]
const legacyDaily = '# 日报\n## 今天做了什么\n### 个人工作台：报告规则调整\n1. 报告规则：已完成两章结构。\n## 理解与产出\n### 个人工作台：产出说明\n1. 交付物：形成报告规则文档。\n## 还没弄懂\n- 旧卡点：看不到后续运行。\n## 建议\n- 旧建议：再花时间测一遍。'

function fixture({ output = '', fail = false, missing = [], items = [{ day: '2026-11-02', text: legacyDaily, meta: {} }] } = {}) {
  const calls = []
  const context = {
    SOURCE_LABEL: { codex: 'Codex' },
    periodRange: () => range, shortLabelOf: () => ({ text: '示例期间' }), dayOf: () => '2026-11-02', weekdayOf: () => '周一', periodKey: () => '2026-W45', dayStart: () => 1,
    clockOf: () => '09:00', productsOf: () => [], sha256: () => 'example-hash',
    readDailyReports: async () => ({ items, missing }), spanAnnotations: async () => { throw new Error('independent generation must not read annotations') },
    callModelWithRetry: async (_rt, system, input) => {
      calls.push({ system, input })
      if (fail) throw new Error('model-unavailable')
      return { text: output, provider: 'mock', model: 'mock', finish: { kind: 'stop' } }
    },
  }
  const api = runInNewContext(`${prompts}\n${definitions}\n({composeDaily, composeSpan})`, context)
  const compose = async (scope, period, sourceSessions = sessions) => {
    const meta = { stats: { turns: 1, toolCalls: 0 }, counts: { codex: 1 }, projects: { 个人工作台: 1 } }
    const result = period === 'daily'
      ? await api.composeDaily({}, scope, '2026-11-02', range, sourceSessions, meta)
      : await api.composeSpan({}, {}, scope, period, '2026-W45', range, meta)
    return { text: typeof result === 'string' ? result : result.text, error: result.error, meta }
  }
  return { calls, compose }
}

test('six composition routes use project daily records and two-section span reports', async () => {
  for (const [scope, periods] of Object.entries(expected)) for (const [period, [first, second]] of Object.entries(periods)) {
    const output = period === 'daily' ? '### 个人工作台：报告规则调整\n介绍：整理个人报告。\n1. 报告规则：已完成项目结构。\n\n产出：报告规则文档。' : `## ${first}\n### 个人工作台：报告规则调整\n1. 报告规则：已完成两章结构。\n## 建议\n- 额外检查。\n## ${second}\n暂无明确计划。`
    const env = fixture({ output })
    const result = await env.compose(scope, period)
    assert.equal(result.meta.model.fallback, false, scope + ':' + period)
    assert.deepEqual([...result.text.matchAll(/^## (.+)$/gm)].map(match => match[1]), period === 'daily' ? [] : [first, second])
    assert.match(result.text, /### (?:1\. )?个人工作台：报告规则调整/)
    assert.doesNotMatch(result.text, /额外检查|^>/m)
    assert.equal(env.calls.length, 1)
    if (period !== 'daily') assert.doesNotMatch(env.calls[0].input, /旧卡点|旧建议/)
  }
})

test('both empty daily paths skip the model and show a neutral empty record', async () => {
  for (const scope of ['work', 'study']) {
    const env = fixture()
    const result = await env.compose(scope, 'daily', [])
    assert.equal(env.calls.length, 0)
    assert.equal(result.meta.model.reason, 'no-session')
    assert.deepEqual([...result.text.matchAll(/^## (.+)$/gm)].map(match => match[1]), expected[scope].daily)
    assert.doesNotMatch(result.text, /建议|还没弄懂|问题与/)
  }
})

test('model failures keep the appropriate daily or span structure without reviving suggestions', async () => {
  for (const [scope, periods] of Object.entries(expected)) for (const [period, headings] of Object.entries(periods)) {
    const env = fixture({ fail: true, items: [{ day: '2026-11-02', text: legacyDaily, meta: {} }, { day: '2026-11-03', text: legacyDaily, meta: {} }] })
    const result = await env.compose(scope, period)
    assert.equal(result.meta.model.fallback, true)
    assert.deepEqual([...result.text.matchAll(/^## (.+)$/gm)].map(match => match[1]), headings)
    assert.match(result.text, /### 个人工作台：/)
    assert.doesNotMatch(result.text, /旧卡点|旧建议|再花时间测一遍|进行中 \/ 未见收尾|^>/m)
    if (period !== 'daily') {
      const projectHeadings = /^### 个人工作台：/gm
      assert.equal([...result.text.matchAll(projectHeadings)].length, 1, 'same project merges across days')
      assert.match(result.text, /暂无明确计划/)
    }
  }
})

test('malformed model outlines use the fallback instead of saving an advice-only report', async () => {
  const env = fixture({ output: '## 建议\n- 重新做一轮测试。' })
  const result = await env.compose('study', 'daily')
  assert.equal(result.meta.model.fallback, true)
  assert.equal(result.meta.model.error, 'report-outline-missing-content')
  assert.doesNotMatch(result.text, /重新做一轮测试/)
})

test('span composition still refuses to invent a report when no daily source exists', async () => {
  const env = fixture({ items: [] })
  assert.equal((await env.compose('work', 'weekly')).error, 'no-daily')
  assert.equal(env.calls.length, 0)
})

test('summaries report missing daily records without a model or source footer', async () => {
  const env = fixture({ fail: true, missing: ['2026-11-03'] })
  const result = await env.compose('work', 'weekly')
  assert.doesNotMatch(result.text, /^> |数据可能不完整|缺 11-03/)
  assert.doesNotMatch(result.text, /依据|由 .* 汇总|模型不可用/)
  assert.equal(result.meta.dailies.used.length, 1)
  assert.deepEqual(result.meta.dailies.missing, ['2026-11-03'])
})
