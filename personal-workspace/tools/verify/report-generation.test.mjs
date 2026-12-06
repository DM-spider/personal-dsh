import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// 执行生产生成入口，替换模型与存储边界，不启动宿主或读取真实会话。
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const promptStart = source.indexOf('function reportHeadings(')
const promptEnd = source.indexOf('async function callModel(', promptStart)
const prompts = source.slice(promptStart, promptEnd)
const names = ['clip', 'clipHeadTail', 'stripDailyHeading', 'splitReportSections', 'dailyContent', 'summarizeDailySections', 'normalizeMarkdown', 'formatDailyProjects', 'formatReportBody', 'formatWeeklyWork', 'weeklySectionKind', 'monthlySectionKind', 'stripListMarker', 'parseWeeklyProject', 'parseWeeklyProjects', 'weeklyProjectText', 'splitPlanLabel', 'parseWeeklyPlans', 'weeklyPlanText', 'emptyDailySections', 'cleanModelText', 'buildDailyDigest', 'allocateProjectBudgets', 'aggregateDailies', 'cnDateText', 'weeklyPeriodText', 'clockStamp', 'headerOf', 'renderDaily', 'baseName', 'projectKeyOfName', 'reportProjectKey', 'reportProjectName', 'reportProjectBlocks', 'projectBlockHash', 'dailyProjectSections', 'resolveSectionDisplayName', 'groupDailyProjects', 'cleanProjectHeadingLabel', 'projectMatchesLabel', 'matchProjectBlock', 'isHollowDailyProject', 'projectBlockText', 'projectFallbackWeekly', 'composeDaily', 'composeWeekly', 'composeMonthly', 'composeSpan']
const definitions = names.map(name => {
  const start = source.indexOf((['composeDaily', 'composeWeekly', 'composeMonthly', 'composeSpan'].includes(name) ? 'async ' : '') + `function ${name}(`)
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
    clockOf: () => '09:00', productsOf: () => [], sha256: value => createHash('sha256').update(value).digest('hex'),
    readDailyReports: async () => ({ items, missing }), spanAnnotations: async () => { throw new Error('independent generation must not read annotations') },
    callModelWithRetry: async (_rt, system, input) => {
      calls.push({ system, input })
      if (fail) throw new Error('model-unavailable')
      return { text: output, provider: 'mock', model: 'mock', finish: { kind: 'stop' } }
    },
  }
  const api = runInNewContext(`${prompts}\n${definitions}\n({composeDaily, composeSpan, buildDailyDigest, allocateProjectBudgets})`, context)
  const compose = async (scope, period, sourceSessions = sessions, cfg = {}) => {
    const meta = { stats: { turns: 1, toolCalls: 0 }, counts: { codex: 1 }, projects: { 个人工作台: 1 } }
    const result = period === 'daily'
      ? await api.composeDaily({}, scope, '2026-11-02', range, sourceSessions, meta, cfg)
      : await api.composeSpan({}, cfg, scope, period, '2026-W45', range, meta)
    return { text: typeof result === 'string' ? result : result.text, error: result.error, meta }
  }
  return { calls, compose, api }
}

test('six composition routes use project daily records and two-section span reports', async () => {
  for (const [scope, periods] of Object.entries(expected)) for (const [period, [first, second]] of Object.entries(periods)) {
    const output = period === 'daily' ? '### P1：报告规则调整\n介绍：整理个人报告。\n1. 报告规则：已完成项目结构。\n\n产出：报告规则文档。' : `## ${first}\n### ${period === 'weekly' ? 'P1' : '个人工作台'}：报告规则调整\n1. 报告规则：已完成两章结构。\n## 建议\n- 额外检查。\n## ${second}\n暂无明确计划。`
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


test('same mapped name merges multiple directories in daily and weekly while discarding invented headings', async () => {
  const other = { ...sessions[0], id: 'session-2', project: '评测工具' }
  const first = await fixture({ output: '### P1：整理报告\n1. 核对报告规则。\n### 虚构项目\n1. 这条不应出现。' })
    .compose('work', 'daily', [sessions[0]], { reportNames: { 'folder:个人工作台': '旧名称' } })
  const second = await fixture({ output: '### P1：完成归组与测评\n1. 完成归组修改并验证测评页面。' })
    .compose('work', 'daily', [sessions[0], other], { reportNames: { 'folder:个人工作台': '新名称', 'folder:评测工具': '新名称' } })
  assert.doesNotMatch(first.text, /虚构项目|这条不应出现/)
  assert.equal([...second.text.matchAll(/^### 新名称：/gm)].length, 1, 'same mapped display name merges into one daily section')
  assert.deepEqual([...second.meta.projectSections[0].sourceNames].sort(), ['个人工作台', '评测工具'].sort())
  const env = fixture({ items: [{ day: '2026-11-02', ...first }, { day: '2026-11-03', ...second }],
    output: '## 本周工作与进展\n### P1：整理报告与测评\n1. **规则与测评**：完成报告归组修改并验证测评页面。\n### 伪造分类\n1. 这条也不应出现。\n## 下周计划\n### P1\n1. 补全记录。' })
  const { text } = await env.compose('work', 'weekly', sessions, { reportNames: { 'folder:个人工作台': '新名称', 'folder:评测工具': '新名称' } })
  assert.match(env.calls[0].input, /【P1】新名称（2 天有记录/)
  assert.doesNotMatch(env.calls[0].input, /【P2】/)
  assert.equal([...text.matchAll(/^### 新名称：/gm)].length, 1, 'same mapped display name merges into one weekly section')
  assert.match(text, /### 新名称：整理报告与测评/)
  assert.match(text, /### 新名称\n\n1\. 补全记录/)
  assert.doesNotMatch(text, /旧名称|伪造分类|这条也不应出现|### P1/)
})

test('weekly accepts real project names, markdown fences, 下周工作计划, and omits hollow projects with intro paragraphs', async () => {
  const daily = [
    '# 2026年12月4日 周五 工作日报',
    '',
    '### 漏损智能体：完成测评平台优化',
    '1. 优化时间轴报告与产销差临时题。',
    '产出：新版测评报告可用。',
    '',
    '### AI工作文档管理：开展会议纪要整理',
    '两项文档分别对应应急监测讨论和漏损业务对接。',
    '1. 开展漏损对接会议纪要整理。',
    '产出：本次会话未形成可确认的交付物。',
  ].join('\n')
  const env = fixture({
    items: [{ day: '2026-12-04', text: daily, meta: { projects: { '漏损智能体': 2, 'AI工作文档管理': 1 } } }],
    output: [
      '```markdown',
      '## 一、本周工作与进展',
      '',
      '### 漏损智能体：完成测评时间轴与产销差题库优化',
      '1. **测评能力升级**：上线执行时间轴报告并完成产销差临时题拆分，便于逐题核验。',
      '',
      '## 二、下周工作计划',
      '',
      '### 漏损智能体',
      '1. 推进测评平台输出端优化。',
      '```',
    ].join('\n'),
  })
  const result = await env.compose('work', 'weekly')
  assert.equal(result.meta.model.fallback, false, 'fenced output and real project names must match without falling back')
  assert.match(result.text, /### 漏损智能体：完成测评时间轴与产销差题库优化/)
  assert.match(result.text, /## 二、下周计划\n\n### 漏损智能体\n\n1\. 推进测评平台输出端优化。/)
  assert.doesNotMatch(result.text, /AI工作文档管理|本周记录|```/)
})

test('daily digest covers beyond 24 turns with input/output pairs, head+tail replies, and no tool errors', () => {
  const env = fixture()
  const turns = Array.from({ length: 32 }, (_, idx) => ({
    startedAt: 1 + idx,
    endKind: 'completed',
    requests: [{ text: `第 ${idx + 1} 轮需求：处理模块 ${idx + 1}` }],
    results: [{ text: idx === 31 ? '开头说明：开始执行重构。' + '中间细节过程。'.repeat(60) + '最终结论：已完成第32轮上线交付。' : `第 ${idx + 1} 轮完成。` }],
    errors: [{ tool: 'bash', message: 'npm test exited with code 1' }],
  }))
  turns.push({ startedAt: 99, endKind: 'completed', requests: [{ text: '继续' }], results: [{ text: '好的' }], errors: [] })
  turns.push({ startedAt: 100, endKind: 'completed', requests: [{ text: '继续' }], results: [{ text: '已完成最后一项核对并输出最终结论文档。' }], errors: [] })
  const digest = env.api.buildDailyDigest([{ id: 's1', project: '漏损智能体', title: '长会话', source: 'codex', stats: { turns: turns.length }, turns }], range, { stats: { sessions: 1, turns: turns.length } })
  assert.match(digest, /第 1 轮需求/)
  assert.match(digest, /第 32 轮需求/)
  assert.match(digest, /最终结论：已完成第32轮上线交付。/, 'long assistant output retains tail conclusion')
  assert.match(digest, /已完成最后一项核对并输出最终结论文档。/, 'trivial continuation with substantive output is kept')
  assert.doesNotMatch(digest, /另有 .* 轮略|\[工具报错\]|npm test exited/)
})

test('monthly groups dailies by project with reportNames merge, weighted budgets, and hollow omission', async () => {
  const d1 = '# 2026年11月2日 工作日报\n\n### water-loss-agent：推进测评改造\n1. 完成测评时间轴升级。\n产出：新版测评页上线。\n\n### 临时目录：零碎探索\n1. 已启动结构整理。\n产出：本次会话未形成可确认的交付物。'
  const d2 = '# 2026年11月18日 工作日报\n\n### agent_accuracy_evaluator：扩展产销差题库\n1. 完成产销差指标题库验证。\n产出：验证集可用。'
  const env = fixture({
    items: [
      { day: '2026-11-02', text: d1, meta: { projects: { 'water-loss-agent': 2, '临时目录': 1 } } },
      { day: '2026-11-18', text: d2, meta: { projects: { 'agent_accuracy_evaluator': 3 } } },
    ],
    output: '## 本月工作\n\n### P1：完成测评平台与题库升级\n1. **测评能力建设**：升级时间轴视图并完成产销差验证集建设。\n\n### 虚构项目\n1. 不应出现。\n\n## 下月计划\n\n### P1\n1. 推进业务方试用。',
  })
  const cfg = { reportNames: { 'folder:water-loss-agent': '漏损智能体', 'folder:agent_accuracy_evaluator': '漏损智能体' } }
  const result = await env.compose('work', 'monthly', sessions, cfg)
  assert.equal(result.meta.model.fallback, false)
  assert.match(env.calls[0].input, /【P1】漏损智能体（2 天有记录，5 个会话）/)
  assert.match(result.text, /## 本月工作\n\n### 漏损智能体：完成测评平台与题库升级/)
  assert.match(result.text, /## 下月计划\n\n### 漏损智能体\n\n1\. 推进业务方试用。/)
  assert.doesNotMatch(result.text, /临时目录|虚构项目|不应出现|### P1/)

  const budgets = env.api.allocateProjectBudgets([
    { rawLength: 12000, weight: 20000 },
    { rawLength: 500, weight: 600 },
    { rawLength: 500, weight: 600 },
  ], 15000, 450, 12000)
  assert.deepEqual(budgets, [12000, 500, 500], 'small projects never starve the core project')
})
