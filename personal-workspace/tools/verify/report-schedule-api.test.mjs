import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

test('real config and status routes isolate task settings and reject invalid cron atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-report-cron-test-'))
  try {
    const source = fileURLToPath(new URL('../../packages/plugin-daily-report/', import.meta.url))
    for (const file of ['index.js','interaction-review.js','project-scope.js','ref-docs.js','report-schedule.js','codex-source.js','claude-source.js','alma-source.js', 'opencode-source.js','antigravity-source.js','sync-source.js','sync-git.js']) await copyFile(join(source,file),join(dir,file))
    await writeFile(join(dir,'package.json'), '{"type":"module"}')
    await mkdir(join(dir,'.report'))
    const blockedSource = join(dir, 'not-a-directory')
    await writeFile(blockedSource, '')
    await writeFile(join(dir,'.report','config.json'),JSON.stringify({sources:[{kind:'dsh'},{kind:'codex',path:blockedSource}],outputs:[join(dir,'reports')],projects:[],migrated:true,scopesMigrated:true,schedule:{enabled:true,cron:'15 20 * * *'}}))
    const { apply } = await import(pathToFileURL(join(dir,'index.js')).href)
    const routes = new Map()
    let dshScans = 0
    apply({
      sessionQuery: { listSessions: async()=>{dshScans++;return []} },
      webServer: { register: definition=>{ routes.set(definition.path,definition.handler);return ()=>{} } },
      effect(setup, name) { if(!name.endsWith('.scheduler'))setup() },
    }, {dataRoot:join(dir,'data'),root:join(dir,'reports')})
    const request = async (url, body) => {
      const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))])
      req.url=url;req.method=body===undefined?'GET':'POST'
      const result={}
      await routes.get(url.split('?')[0])(req,{writeHead(code){result.status=code},end(text){result.body=text?JSON.parse(text):null}})
      return result
    }
    const config=await request('/report/config')
    assert.equal(config.body.schedules.work.daily.enabled,true)
    assert.equal(config.body.schedules.work.daily.cron,'15 20 * * *')
    assert.equal(config.body.schedules.work.weekly.enabled,false)
    const updates = await Promise.all([
      request('/report/config',{schedule:{scope:'work',period:'weekly',enabled:true,cron:'0 1 * * 1'}}),
      request('/report/config',{schedule:{scope:'study',period:'monthly',enabled:true,cron:'30 2 1 * *'}}),
      request('/report/config',{schedule:{scope:'work',period:'monthly',enabled:true,cron:'15 1 1 * *'}}),
    ])
    for (const update of updates) assert.equal(update.status,200,JSON.stringify(update.body))
    for(const scope of ['work','study'])for(const period of ['daily','weekly','monthly']){
      const status=await request(`/report/status?scope=${scope}&period=${period}`)
      assert.equal(status.status,200)
      assert.equal(status.body.config.schedule.scope,scope)
      assert.equal(status.body.config.schedule.period,period)
      assert.equal(status.body.config.schedule.cron,status.body.config.schedules[scope][period].cron)
      assert.ok(status.body.config.schedule.nextRunAt>Date.now())
      assert.equal(status.body.config.sources.find(row=>row.kind==='dsh').readable,true)
      assert.equal(status.body.config.sources.find(row=>row.kind==='codex').readable,false)
    }
    assert.equal(dshScans,0,'status must not enumerate DSH sessions')
    const before=await readFile(join(dir,'.report','config.json'),'utf8')
    const invalid=await request('/report/config',{schedule:{scope:'work',period:'weekly',cron:'99 99 * * *'}})
    assert.equal(invalid.status,400)
    assert.equal(invalid.body.error,'bad-cron')
    assert.equal(await readFile(join(dir,'.report','config.json'),'utf8'),before)
    const saved=JSON.parse(before)
    assert.equal(saved.schedules.work.weekly.enabled,true)
    assert.equal(saved.schedules.work.monthly.cron,'15 1 1 * *')
    assert.equal(saved.schedules.study.monthly.enabled,true)
    assert.equal(saved.schedules.work.daily.cron,'15 20 * * *')
    assert.equal(saved.schedules.study.weekly.enabled,false)
    assert.equal(saved.version,10)
    const weekly=await request('/report/generate',{scope:'work',period:'weekly',key:'2026-W44'})
    assert.equal(weekly.body.error,'no-daily','Summaries should require daily reports rather than active session sources')
    const anchor = Date.parse('2026-11-11T12:00:00+08:00')
    const RealDate = globalThis.Date
    globalThis.Date = class extends RealDate { static now() { return anchor } }
    try {
      const daily = await request('/report/status?scope=study&period=daily&key=2026-11-11')
      assert.equal(daily.body.shortLabel.weekday, '周三')
      const weekly = await request('/report/status?scope=study&period=weekly&key=2026-W46')
      assert.deepEqual(weekly.body.range, { start: Date.parse('2026-11-09T00:00:00+08:00'), end: Date.parse('2026-11-16T00:00:00+08:00') })
      const workWeeklyStatus = await request('/report/status?scope=work&period=weekly&key=2026-W46')
      assert.deepEqual(workWeeklyStatus.body.range, { start: Date.parse('2026-11-09T00:00:00+08:00'), end: Date.parse('2026-11-14T00:00:00+08:00') })
      const monthly = await request('/report/status?scope=study&period=monthly&key=2026-11')
      assert.deepEqual(monthly.body.range, { start: Date.parse('2026-11-01T00:00:00+08:00'), end: Date.parse('2026-12-01T00:00:00+08:00') })
      for (const day of ['2026-11-08', '2026-11-09', '2026-11-14']) {
        const folder = join(dir, 'reports', 'study', 'daily', day)
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'draft.md'), '# 学习日报\n### 项目：本期事项\n1. 完成任务。\n')
        if (day === '2026-11-09') await writeFile(join(folder, 'meta.json'), JSON.stringify({ sourceErrors: [{ message: '测试读取失败' }] }))
      }
      for (const day of ['2026-11-08', '2026-11-09']) {
        const folder = join(dir, 'reports', 'work', 'daily', day)
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'draft.md'), '# 工作日报\n### 项目：本期事项\n1. 完成工作。\n')
      }
      const span = await request('/report/generate',{scope:'study',period:'weekly',key:'2026-W46'})
      assert.equal(span.body.ok, true, JSON.stringify(span.body))
      assert.deepEqual(span.body.meta.dailies, { used: ['2026-11-09'], missing: ['2026-11-10', '2026-11-11'] })
      assert.match(span.body.meta.sourceErrors[0].message, /11-09/)
      const workSpan = await request('/report/generate',{scope:'work',period:'weekly',key:'2026-W46'})
      assert.equal(workSpan.body.ok, true, JSON.stringify(workSpan.body))
      assert.deepEqual(workSpan.body.meta.dailies, { used: ['2026-11-08', '2026-11-09'], missing: ['2026-11-10', '2026-11-11'] })
      assert.match(workSpan.body.text, /^\*\*周报周期：\*\* 2026 年 11 月 9 日—11 月 13 日 {2}$/m)
      const month = await request('/report/generate',{scope:'study',period:'monthly',key:'2026-11'})
      assert.deepEqual(month.body.meta.dailies.used, ['2026-11-08', '2026-11-09'])
      assert.ok(month.body.meta.dailies.missing.every(day => day <= '2026-11-11'))
    } finally { globalThis.Date = RealDate }
  }finally{
    const absolute=resolve(dir)
    assert.ok(absolute.startsWith(resolve(tmpdir())+sep)&&basename(absolute).startsWith('dsh-report-cron-test-'))
    await rm(absolute,{recursive:true,force:true})
  }
})
