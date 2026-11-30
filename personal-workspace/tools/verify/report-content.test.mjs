import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

// 提取生产文本处理函数，不启动插件或读取个人数据。
const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
const helpers = ['clip', 'stripDailyHeading', 'splitReportSections', 'dailyContent', 'summarizeDailySections', 'normalizeMarkdown', 'annotationInput', 'reportHeadings', 'formatDailyProjects', 'formatReportBody', 'formatWeeklyWork', 'weeklySectionKind', 'stripListMarker', 'parseWeeklyProject', 'parseWeeklyProjects', 'weeklyProjectText', 'splitPlanLabel', 'parseWeeklyPlans', 'weeklyPlanText']
const definitions = helpers.map((name) => {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start)
  return source.slice(start, end)
}).join('\n')
const summarize = runInNewContext(`${definitions}\nsummarizeDailySections`)
const normalize = runInNewContext(`${definitions}\nnormalizeMarkdown`)
const annotationInput = runInNewContext(`${definitions}\nannotationInput`)
const format = runInNewContext(`${definitions}\nformatReportBody`)

test('revision notes preserve complete instructions without placeholders', () => {
  const notes = annotationInput([
    { quote: '第一段原句\n第二段原句', note: '这里写清楚做了什么\nxxxx' },
    { quote: '', note: '整篇再聚焦结果' },
    { quote: '旧原句', note: '   ' },
  ])
  assert.match(notes, /原句：第一段原句 第二段原句\n {2}意见：这里写清楚做了什么/)
  assert.match(notes, /针对：整篇\n {2}意见：整篇再聚焦结果/)
  assert.doesNotMatch(notes, /xxxx|旧原句/)
  assert.ok(annotationInput([{ quote: 'x', note: '很长'.repeat(1000) }]).includes('很长'.repeat(1000)))
})

test('weekly and monthly digest retain outcomes and remove legacy review sections', () => {
  const text = '# 工作日报\n\n> 日期和来源\n\n## 今天做了什么\n- ' + '工作进展'.repeat(600)
    + '\n\n## 产出与收获\n### 工作台：形成设计方案\n1. 产出：完成交互说明。\n\n## 未完成事项\n- 等待验收\n\n## 问题与建议\n- 验收口径不明确导致返工 下次先约定验收条件'
  for (const cap of [500, 1200]) {
    const digest = summarize(text, cap)
    assert.ok(digest.length <= cap)
    assert.match(digest, /## 今天做了什么\n/)
    assert.match(digest, /## 产出与收获\n### 工作台：形成设计方案/)
    assert.match(digest, /产出：完成交互说明/)
    assert.doesNotMatch(digest, /未完成事项|问题与建议|等待验收|再约定验收条件/)
    assert.doesNotMatch(digest, /日期和来源/)
  }
})

test('legacy study doubts and suggestions cannot become summary input', () => {
  for (const last of ['建议', '问题与不足', '还没弄懂']) {
    const digest = summarize('## 今天学了什么\n' + '学习记录'.repeat(500) + `\n## ${last}\n- 需要进一步查证`, 500)
    assert.doesNotMatch(digest, /需要进一步查证/)
    assert.match(digest, /## 今天学了什么/)
  }
})

test('short reports preserve Markdown and unstructured legacy reports remain bounded', () => {
  const short = '## 今天做了什么\n- 完成验证\n\n## 产出与收获\n- 形成交互说明'
  assert.equal(summarize(short, 500), short.replace(/\n{2,}/g, '\n'))
  assert.ok(summarize('旧稿'.repeat(500), 500).length <= 501)
})

test('weekly and monthly outputs retain required chapters with project summaries and details', () => {
  const expected = {
    work: { daily: [], weekly: ['一、本周工作与进展', '二、下周计划'], monthly: ['本月工作', '下月计划'] },
    study: { daily: [], weekly: ['本周工作', '下周计划'], monthly: ['本月工作', '下月计划'] },
  }
  const legacy = {
    work: { daily: '', weekly: '本周工作', monthly: '本月工作' },
    study: { daily: '', weekly: '本周工作', monthly: '本月工作' },
  }
  for (const [scope, periods] of Object.entries(expected)) for (const [period, headings] of Object.entries(periods)) {
    if (period === 'daily') continue
    const first = legacy[scope][period]
    const second = period === 'weekly' ? '下周计划' : '下月计划'
    const body = format(`## ${first}\n### 工作台：完成交互改造\n1. 批注：支持就地记录。\n## 建议\n- 再测试一遍。\n## ${second}\n### 工作台：交付说明\n1. 说明：形成使用文档。\n## 还没弄懂\n- 无法确认运行效果。`, scope, period)
    assert.deepEqual([...body.matchAll(/^## (.+)$/gm)].map(match => match[1]), headings)
    if (scope === 'work' && period === 'weekly') {
      assert.match(body, /### 工作台：完成交互改造\n\n1\. 批注：支持就地记录/)
      assert.match(body, /## 二、下周计划\n\n### 工作台\n\n1\. 说明：形成使用文档。/)
    } else {
      assert.match(body, /### 工作台：完成交互改造\n\n1\. 批注：支持就地记录/)
    }
    assert.doesNotMatch(body, /再测试一遍|无法确认运行效果/)
  }
})

test('personal weekly template keeps unnumbered projects with direct numbered details', () => {
  const body = format([
    '## 一、本周工作与进展',
    '### 1. 水量溯源：完成沟通提纲修订',
    '- **本周进展：**',
    '  1. 按沟通结果修订提纲第1部分。',
    '  2. 建立任务WST-4并归入探索阶段。',
    '- **成果或产出：** 修订后的沟通提纲文档。',
    '- **当前状态：** 进行中',
    '### 8. 漏损智能体：整理汇报材料',
    '- **本周进展**：形成按顺序阅读的材料索引。',
    '## 三、下周计划',
    '### 水量溯源：待需求确定',
    '1. 待需求确定后明确分工。',
  ].join('\n'), 'work', 'weekly')
  assert.match(body, /^## 一、本周工作与进展\n\n### 水量溯源：完成沟通提纲修订\n\n1\. 按沟通结果修订提纲第1部分。\n2\. 建立任务WST-4/)
  assert.match(body, /### 漏损智能体：整理汇报材料\n\n1\. 形成按顺序阅读的材料索引。/)
  assert.match(body, /## 二、下周计划\n\n### 水量溯源\n\n1\. 待需求确定后明确分工。$/)
  assert.doesNotMatch(body, /### \d+\.|本周进展|成果或产出|当前状态|问题与需要的支持|个人研究或学习/)
})

test('personal weekly template drops legacy optional chapters and status fields', () => {
  const body = format([
    '## 本周工作与进展',
    '### 项目甲：完成方案',
    '- **本周进展：** 形成说明。',
    '- **当前状态：** 部分完成，等待复测。',
    '### 项目乙：推进接入',
    '- **本周进展：** 完成授权联调。',
    '- **当前状态：** 一切顺利。',
    '## 问题与需要的支持',
    '| 问题或待决策事项 | 当前影响 | 需要谁做什么 | 期望时间 |',
    '|---|---|---|---|',
    '| 统计口径未定 | 复核受阻 | 业务负责人确认 | 待确认 |',
    '## 下周计划',
    '暂无明确计划。',
    '## 个人研究或学习',
    '阅读了检索增强资料并完成练习。',
  ].join('\n'), 'work', 'weekly')
  assert.match(body, /### 项目甲：完成方案\n\n1\. 形成说明。/)
  assert.match(body, /### 项目乙：推进接入\n\n1\. 完成授权联调。/)
  assert.match(body, /## 二、下周计划\n\n暂无明确计划。$/)
  assert.doesNotMatch(body, /本周进展|当前状态|部分完成|一切顺利|问题与需要的支持|统计口径|个人研究或学习|阅读了/)
})

test('personal weekly plans group by project and strip heading summaries', () => {
  const body = format([
    '## 本周工作与进展',
    '### 项目甲：完成方案',
    '1. 形成说明。',
    '## 下周计划',
    '### 项目甲：继续复核',
    '1. 说明：继续复核。',
    '### 项目乙',
    '1. 准备下一轮样本。',
  ].join('\n'), 'work', 'weekly')
  assert.match(body, /## 二、下周计划\n\n### 项目甲\n\n1\. 说明：继续复核。\n\n### 项目乙\n\n1\. 准备下一轮样本。$/)
})

test('missing plans remain unspecified and a missing main section rejects malformed generation', () => {
  const body = format('## 本周工作\n### 项目甲：完成方案\n1. 方案：形成说明。\n## 问题与建议\n- 下周再验一次。', 'work', 'weekly')
  assert.match(body, /## 二、下周计划\n\n暂无明确计划。$/)
  assert.doesNotMatch(body, /再验一次/)
  assert.throws(() => format('## 建议\n- 下周重跑。', 'study', 'weekly'), /report-outline-missing-content/)
})

test('daily records combine each project introduction, details and output without global sections', () => {
  const input = '### 工作台：整理日报\n介绍：把个人工作记录按项目整理。\n1. 规则：完成项目式模板。\n\n产出：报告规则文档。\n\n### 学习工具：完成练习\n介绍：练习异步调用。\n1. 练习：实现任务等待。\n\n产出：异步示例。'
  for (const scope of ['work', 'study']) {
    const body = format(input, scope, 'daily')
    assert.equal([...body.matchAll(/^### /gm)].length, 2)
    assert.doesNotMatch(body, /^## /m)
    assert.match(body, /介绍：把个人工作记录按项目整理/)
    assert.match(body, /产出：报告规则文档/)
    assert.match(body, /产出：异步示例/)
  }
})

test('legacy split daily content merges the same project and drops removed advice', () => {
  const input = '## 今天做了什么\n### 工作台：改进日报\n1. 模板：完成修改。\n## 产出与收获\n### 工作台：报告文档\n产出：规则说明。\n## 建议\n- 再测试一遍。'
  const body = format(input, 'work', 'daily')
  assert.equal([...body.matchAll(/^### 工作台：/gm)].length, 1)
  assert.match(body, /模板：完成修改/)
  assert.match(body, /产出：规则说明/)
  assert.doesNotMatch(body, /今天做了什么|产出与收获|建议|再测试/)
})

test('project daily summaries preserve later projects and exclude an appended advice section', () => {
  const text = '### 项目甲：功能修改\n1. 详情：' + '功能记录'.repeat(400) + '\n产出：项目甲文档。\n### 项目乙：完成方案\n1. 方案：形成交付说明。\n产出：方案文档。\n## 建议\n- 重做测试。'
  const digest = summarize(text, 500)
  assert.match(digest, /### 项目甲：/)
  assert.match(digest, /### 项目乙：/)
  assert.match(digest, /产出：项目甲文档。/)
  assert.match(digest, /产出：方案文档。/)
  assert.doesNotMatch(digest, /重做测试/)
  assert.ok(digest.length <= 500)
})

test('bounded summaries retain complete sentences instead of cutting through details', () => {
  const text = '### 项目甲：调整报告\n1. 已将生成与修改分开。' + '这句说明具体改动和必要条件。'.repeat(40) + '\n产出：可独立生成的报告。'
  const digest = summarize(text, 180)
  assert.ok(digest.length <= 180)
  assert.match(digest, /产出：可独立生成的报告。/)
  assert.doesNotMatch(digest, /…/)
  for (const line of digest.split('\n').filter(line => !line.startsWith('#') && !line.startsWith('［'))) assert.match(line, /[。！？]$/)
})

test('oversized headings never leave their details under another project', () => {
  const digest = summarize('### ' + '长标题'.repeat(100) + '\n产出：不可误归到其他项目的成果。\n### 项目乙：方案\n产出：乙项目文档。', 120)
  assert.doesNotMatch(digest, /不可误归/)
  assert.match(digest, /项目乙/)
})

test('legacy advice headings inside code samples do not truncate valid outcomes', () => {
  const text = '## 理解与产出\n### Markdown：理解标题层级\n```md\n## 建议\n示例标题\n```\n1. 收获：理解代码块与章节的区别。\n## 还没弄懂\n- 让用户重新核对。'
  const digest = summarize(text, 500)
  assert.match(digest, /## 建议\n示例标题\n```\n1\. 收获/)
  assert.doesNotMatch(digest, /让用户重新核对/)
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
