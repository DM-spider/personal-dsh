import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

// 项目周报只用工作日报和本地项目目录验证；模型不可用时走确定性兜底，不连真实宿主。
test('project weekly reports anchor on a folder and extract only that project from work dailies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-project-test-'))
  try {
    const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
    for (const file of ['index.js', 'interaction-review.js', 'project-scope.js', 'ref-docs.js', 'report-schedule.js', 'codex-source.js', 'claude-source.js', 'alma-source.js', 'opencode-source.js', 'antigravity-source.js', 'sync-source.js', 'sync-git.js']) {
      await copyFile(join(source, file), join(dir, file))
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}')
    await mkdir(join(dir, '.report'))
    const projectPath = join(dir, 'workspace', '项目甲')
    const siblingPath = join(dir, 'workspace', '项目乙')
    const sameNamePath = join(dir, 'other', '项目甲')
    await mkdir(projectPath, { recursive: true })
    await mkdir(siblingPath, { recursive: true })
    await mkdir(sameNamePath, { recursive: true })

    const reports = join(dir, 'reports')
    const daily = async (day, body, meta) => {
      const folder = join(reports, 'work', 'daily', day)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'draft.md'), body)
      if (meta) await writeFile(join(folder, 'meta.json'), JSON.stringify(meta))
    }
    await daily('2026-11-14', '# 2026年11月14日 工作日报\n\n### 项目甲：周末加急修复超时\n\n1. 周末加急修复接口超时并补齐重试。\n\n产出：超时问题已收敛。\n', { projects: { '项目甲': 1 } })
    await daily('2026-11-16', '# 2026年11月16日 工作日报\n\n### 项目甲：完成登录联调\n\n1. 完成登录接口联调，错误码已统一。\n\n产出：登录接口可用于联调。\n\n### 项目乙：整理文档\n\n1. 整理部署文档。\n', { projects: { '项目甲': 2, '项目乙': 1 } })
    await daily('2026-11-17', '# 2026年11月17日 工作日报\n\n### 项目乙：补充部署说明\n\n1. 补充部署步骤。\n')
    await daily('2026-11-18', '# 2026年11月18日 工作日报\n\n### 项目甲：补齐权限校验\n\n1. 补齐管理员权限校验并补充测试。\n\n产出：权限用例通过。\n')
    await daily('2026-11-19', '# 2026年11月19日 工作日报\n\n### 项目甲：修复会话过期\n\n1. 修复会话过期后的跳转。\n')
    await daily('2026-11-20', '# 2026年11月20日 工作日报\n\n### 项目甲：整理本周记录\n\n1. 汇总本周联调结果。\n\n产出：形成联调记录。\n')

    await writeFile(join(dir, '.report', 'config.json'), JSON.stringify({
      version: 10,
      sources: [{ kind: 'dsh' }, { kind: 'codex', path: siblingPath }],
      outputs: [reports],
      reportAuthor: '测试人',
      projectReports: [{ path: projectPath, name: '漏损智能体' }],
      projectSchedules: {},
      projects: [],
      projectRoots: { work: [join(dir, 'workspace')], study: [] },
      migrated: true,
      scopesMigrated: true,
    }))

    const { apply } = await import(pathToFileURL(join(dir, 'index.js')).href)
    const routes = new Map()
    const scans = []
    apply({
      sessionQuery: { listSessions: async () => { scans.push('dsh'); return [] } },
      webServer: { register: definition => { routes.set(definition.path, definition.handler); return () => {} } },
      effect(setup, name) { if (!name.endsWith('.scheduler')) setup() },
    }, { dataRoot: join(dir, 'data'), root: reports })

    const request = async (url, body) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      req.url = url
      req.method = body === undefined ? 'GET' : 'POST'
      const result = {}
      await routes.get(url.split('?')[0])(req, {
        writeHead(code) { result.status = code },
        end(text) { result.body = text ? JSON.parse(text) : null },
      })
      return result
    }

    const empty = await request('/report/status?scope=project')
    assert.equal(empty.status, 200)
    assert.equal(empty.body.project, null)
    assert.deepEqual(empty.body.config.projectReports.map(item => item.name), ['漏损智能体'])
    assert.equal(empty.body.config.projectReports[0].sourceName, '项目甲')
    assert.equal(empty.body.config.projectReports[0].readable, true)
    assert.equal(empty.body.config.projectReports[0].hasReport, false)
    assert.equal(empty.body.config.projectReports[0].schedule.cron, '0 1 * * 1')

    const workStatus = await request('/report/status?scope=work&period=daily&key=2026-11-20')
    assert.equal(workStatus.status, 200)
    assert.deepEqual(workStatus.body.config.projectReports.map(item => item.name), ['漏损智能体'])
    assert.ok(Array.isArray(workStatus.body.config.allNamingProjects))
    const siblingNamed = workStatus.body.config.allNamingProjects.find(item => item.sourceName === '项目乙')
    assert.equal(siblingNamed?.path, siblingPath, 'work project subdirectories resolve to real paths for one-click weekly report enablement')
    assert.ok(siblingNamed?.scopes.includes('work'))
    assert.ok(Object.hasOwn(workStatus.body.config.scheduleNextRuns, 'work:daily'))

    const before = await request(`/report/status?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(before.body.hasReport, false)
    assert.equal(before.body.project.name, '漏损智能体')
    assert.equal(before.body.project.sourceName, '项目甲')

    const generated = await request('/report/generate', { scope: 'project', project: projectPath, key: '2026-W47' })
    assert.equal(generated.body.ok, true, JSON.stringify(generated.body))
    assert.equal(generated.body.meta.model.fallback, true)
    assert.deepEqual(generated.body.meta.dailies.used, ['2026-11-14', '2026-11-16', '2026-11-18', '2026-11-19', '2026-11-20'])
    assert.deepEqual(generated.body.meta.dailies.absent, ['2026-11-17'])
    assert.deepEqual(generated.body.meta.dailies.missing, [])
    assert.match(generated.body.text, /^# 项目周报$/m)
    assert.match(generated.body.text, /^\*\*项目：\*\* 漏损智能体 {2}$/m)
    assert.match(generated.body.text, /^\*\*周报周期：\*\* 2026 年 11 月 16 日—11 月 20 日 {2}$/m)
    assert.match(generated.body.text, /周末加急修复接口超时/)
    assert.doesNotMatch(generated.body.text, /^\*\*姓名：\*\*/m)
    assert.match(generated.body.text, /^## 一、本周工作与进展$/m)
    assert.match(generated.body.text, /^### 漏损智能体：本周记录$/m)
    assert.match(generated.body.text, /^## 二、下周计划\n\n暂无明确计划。$/m)
    assert.equal(/项目乙|整理部署文档/.test(generated.body.text), false, 'other projects must not leak into the project report')
    assert.match(generated.body.name, /^2026-11-16_2026-11-20_漏损智能体_周报\.md$/)
    assert.deepEqual(generated.body.meta.project, { name: '漏损智能体', sourceName: '项目甲', path: projectPath })
    assert.ok(scans.length === 0, 'project generation reads work dailies instead of scanning sessions')

    const after = await request(`/report/status?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(after.body.hasReport, true)
    assert.match(after.body.sha, /^[0-9a-f]{64}$/)
    assert.ok(after.body.filePath.includes(join('projects', '漏损智能体', 'weekly', '2026-W47')))
    assert.equal(after.body.config.projectReports.length, 1)
    assert.equal(after.body.config.projectReports[0].hasReport, true)

    const note = await request('/report/annotations', {
      scope: 'project', period: 'weekly', key: '2026-W47', project: projectPath,
      kind: 'overall', note: '补充接口的验收范围', sha: after.body.sha, reportId: after.body.reportId,
    })
    assert.equal(note.body.ok, true, JSON.stringify(note.body))
    const annotations = await request(`/report/annotations?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(annotations.body.items.length, 1)
    assert.equal(annotations.body.items[0].note, '补充接口的验收范围')

    const renamed = await request('/report/config', { reportNames: { 'folder:项目甲': '漏损智能体新名称' } })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.body.reportNames['folder:项目甲'], '漏损智能体新名称')
    const linked = await request(`/report/status?scope=project&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(linked.body.config.namingProjects[0].name, '漏损智能体新名称')
    assert.equal(linked.body.filePath, after.body.filePath)
    assert.equal(linked.body.text, after.body.text)
    const reset = await request('/report/config', { reportNames: { 'folder:项目甲': '' } })
    assert.equal(reset.status, 200)
    const restored = await request(`/report/status?scope=project&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(restored.body.project.name, '项目甲')
    assert.equal(restored.body.filePath, after.body.filePath)
    await request('/report/config', { reportNames: { 'folder:项目甲': '漏损智能体' } })

    const scheduled = await request('/report/config', { schedule: { scope: 'project', period: 'weekly', project: projectPath, enabled: true, cron: '0 17 * * 5' } })
    assert.equal(scheduled.status, 200)
    assert.deepEqual(scheduled.body.projectSchedules['项目甲'], { enabled: true, cron: '0 17 * * 5' })
    const scheduleStatus = await request(`/report/status?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(scheduleStatus.body.config.schedule.cron, '0 17 * * 5')
    assert.equal(scheduleStatus.body.config.schedule.enabled, true)
    assert.ok(scheduleStatus.body.config.schedule.nextRunAt > Date.now())
    const badSchedule = await request('/report/config', { schedule: { scope: 'project', period: 'weekly', project: projectPath, cron: '99 99 * * *' } })
    assert.equal(badSchedule.status, 400)
    assert.equal(badSchedule.body.error, 'bad-cron')
    assert.equal((await request('/report/config')).body.projectSchedules['项目甲'].cron, '0 17 * * 5')

    const both = await request('/report/config', {
      projectReports: [
        { path: projectPath, name: '漏损智能体' },
        { path: siblingPath, name: '报告工具' },
      ],
    })
    assert.equal(both.status, 200, JSON.stringify(both.body))
    assert.deepEqual(both.body.projectReports.map(item => [item.name, item.sourceName]), [['漏损智能体', '项目甲'], ['报告工具', '项目乙']])
    const batch = await request('/report/generate-all', { key: '2026-W47' })
    assert.equal(batch.body.ok, true, JSON.stringify(batch.body))
    assert.equal(batch.body.generated, 2)
    assert.equal(batch.body.failed, 0)
    assert.deepEqual(batch.body.results.map(item => item.project.name), ['漏损智能体', '报告工具'])
    const siblingStatus = await request(`/report/status?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(siblingPath)}`)
    assert.equal(siblingStatus.body.project.name, '报告工具')
    assert.equal(siblingStatus.body.project.sourceName, '项目乙')
    assert.equal(siblingStatus.body.hasReport, true)
    assert.ok(siblingStatus.body.filePath.includes(join('projects', '报告工具', 'weekly', '2026-W47')))
    assert.match(siblingStatus.body.text, /^\*\*项目：\*\* 报告工具 {2}$/m)
    assert.match(siblingStatus.body.text, /^### 报告工具：/m)
    const branchStatus = await request(`/report/status?scope=project&period=weekly&key=2026-W47&project=${encodeURIComponent(projectPath)}`)
    assert.equal(branchStatus.body.config.projectReports.filter(item => item.hasReport).length, 2)
    assert.ok(branchStatus.body.filePath.includes(join('projects', '漏损智能体', 'weekly', '2026-W47')))

    await daily('2026-11-23', '# 2026年11月23日 工作日报\n\n### 项目甲：补齐导出入口\n\n1. 补齐报告导出入口。\n')
    const partial = await request('/report/generate', { scope: 'project', project: projectPath, key: '2026-W48' })
    assert.equal(partial.body.ok, true, JSON.stringify(partial.body))
    assert.deepEqual(partial.body.meta.dailies.used, ['2026-11-23'])
    assert.deepEqual(partial.body.meta.dailies.missing, ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'])

    const legacy = await request('/report/config', { projectReports: [projectPath, siblingPath] })
    assert.equal(legacy.status, 200)
    assert.deepEqual(legacy.body.projectReports.map(item => [item.path, item.name]), [[projectPath, '项目甲'], [siblingPath, '项目乙']])

    const duplicate = await request('/report/config', { projectReports: [projectPath, siblingPath, sameNamePath] })
    assert.equal(duplicate.status, 400)
    assert.match(duplicate.body.error, /同名项目文件夹/)
    assert.deepEqual((await request('/report/config')).body.projectReports.map(item => item.path), [projectPath, siblingPath])

    const missing = await request('/report/generate', { scope: 'project', project: join(dir, 'workspace'), key: '2026-W47' })
    assert.equal(missing.status, 200)
    assert.equal(missing.body.error, 'no-project')

    const noDaily = await request('/report/generate', { scope: 'project', project: projectPath, key: '2026-W45' })
    assert.equal(noDaily.body.error, 'no-daily')
  } finally {
    const absolute = resolve(dir)
    assert.ok(absolute.startsWith(resolve(tmpdir()) + sep) && basename(absolute).startsWith('dsh-report-project-test-'))
    await rm(absolute, { recursive: true, force: true })
  }
})

test('project weekly format keeps anchored project title and fixed two chapters', async () => {
  const source = await readFile(new URL('../../packages/plugin-daily-report/index.js', import.meta.url), 'utf8')
  const names = ['clip', 'normalizeMarkdown', 'splitReportSections', 'weeklySectionKind', 'stripListMarker', 'parseWeeklyProject', 'parseWeeklyProjects', 'formatProjectWeekly', 'projectKeyOfName']
  const definitions = names.map(name => {
    const start = source.indexOf(`function ${name}(`)
    const end = source.indexOf('\n}', start) + 2
    assert.ok(start >= 0 && end > start, name)
    return source.slice(start, end)
  }).join('\n')
  const { formatProjectWeekly } = await import('data:text/javascript,' + encodeURIComponent(definitions + '\nexport { formatProjectWeekly }'))
  const withPlan = formatProjectWeekly([
    '## 一、本周工作与进展',
    '### 其他项目：不该出现的项目',
    '1. 其他项目事项。',
    '### 项目甲：联调完成',
    '本部分围绕项目甲展开，这段导语不应保留。',
    '1. **接口联调**：完成登录接口联调并补齐权限校验。',
    '## 二、下周计划',
    '### 其他项目',
    '1. 其他项目计划。',
    '### 项目甲',
    '1. 推进业务方联调验收。',
  ].join('\n'), '项目甲')
  assert.match(withPlan, /^## 一、本周工作与进展$/m)
  assert.match(withPlan, /^### 项目甲：联调完成$/m)
  assert.match(withPlan, /^## 二、下周计划\n\n1\. 推进业务方联调验收。$/m)
  assert.doesNotMatch(withPlan, /其他项目|其他项目计划|这段导语不应保留/)

  const withoutPlan = formatProjectWeekly([
    '## 一、本周工作与进展',
    '### 【项目甲】：联调完成',
    '1. **接口联调**：完成登录接口联调。',
  ].join('\n'), '漏损智能体', '项目甲')
  assert.match(withoutPlan, /^### 漏损智能体：联调完成$/m)
  assert.match(withoutPlan, /^## 二、下周计划\n\n暂无明确计划。$/m)
  assert.throws(() => formatProjectWeekly('## 本周工作与进展\n### 其他项目：本周事项\n1. 其他项目事项。', '项目甲'), /report-outline-project-mismatch/)
})
