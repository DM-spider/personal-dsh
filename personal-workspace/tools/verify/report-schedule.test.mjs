import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_CRONS, parseCron, cronMatches, nextCronAt, normalizeSchedules, scheduledKey, dueTasks, runDueTasks } from '../../packages/plugin-daily-report/report-schedule.js'

const at = value => new Date(value).getTime()

test('validates five fields and supports ranges lists and steps', () => {
  assert.ok(parseCron('*/15 8-18/2 * * 1-5'))
  assert.ok(parseCron('0,30 8,19 1 1-12 0,7'))
  for (const text of ['', '* * * *', '60 19 * * *', '0 24 * * *', '0 1 0 * *', '0 1 1 13 *', '0 1 * * 8', '*/0 * * * *', '1/2/3 * * * *', '1-2-3 * * * *', '*/1.5 * * * *', '0 1 ? * *']) assert.equal(parseCron(text), null, text)
})

test('cron and next run use Shanghai time independent of the process timezone', () => {
  const now = at('2026-10-31T11:30:00Z')
  assert.equal(cronMatches(parseCron('30 19 * * *'), now), true)
  assert.equal(cronMatches(parseCron('30 11 * * *'), now), false)
  assert.equal(nextCronAt('30 19 * * *', now), at('2026-11-01T11:30:00Z'))
  assert.equal(nextCronAt('0 1 * * 1', now), at('2026-11-01T17:00:00Z'))
  assert.equal(nextCronAt('0 1 1 * *', now), at('2026-10-31T17:00:00Z'))
})

test('Sunday aliases and restricted day and weekday fields are handled consistently', () => {
  const sunday = at('2026-11-01T01:00:00+08:00')
  assert.equal(cronMatches(parseCron('0 1 * * 0'), sunday), true)
  assert.equal(cronMatches(parseCron('0 1 * * 7'), sunday), true)
  assert.equal(cronMatches(parseCron('0 1 1 * 1'), sunday), true)
  assert.equal(cronMatches(parseCron('0 1 1 * 1'), at('2026-11-02T01:00:00+08:00')), true)
  assert.equal(cronMatches(parseCron('0 1 1 * 1'), at('2026-11-03T01:00:00+08:00')), false)
  assert.equal(cronMatches(parseCron('0 1 1-31 * 1'), at('2026-11-03T01:00:00+08:00')), true)
  assert.equal(cronMatches(parseCron('0 1 */2 * 1'), at('2026-11-02T01:00:00+08:00')), false)
  assert.equal(cronMatches(parseCron('0 1 */2 * 1'), at('2026-11-09T01:00:00+08:00')), true)
})

test('legacy work daily settings survive without enabling newly introduced tasks', () => {
  const cfg = normalizeSchedules({ schedule: { enabled: true, cron: '15 20 * * *' } })
  assert.deepEqual(cfg.work.daily, { enabled: true, cron: '15 20 * * *' })
  for (const scope of ['work','study']) for (const period of ['daily','weekly','monthly']) {
    if (scope === 'work' && period === 'daily') continue
    assert.deepEqual(cfg[scope][period], { enabled: false, cron: DEFAULT_CRONS[period] })
  }
  assert.equal(normalizeSchedules({ schedule: { enabled: true, time: '21:45' } }).work.daily.cron, '45 21 * * *')
  assert.equal(normalizeSchedules({ schedules: { study: { monthly: { enabled: true, cron: '15 2 1 * *' } } } }).study.monthly.enabled, true)
})

test('overnight cron jobs resolve daily weekly and monthly reporting keys', () => {
  assert.equal(scheduledKey('daily', at('2026-11-01T01:00:00+08:00')), '2026-10-31')
  assert.equal(scheduledKey('daily', at('2026-11-01T19:30:00+08:00')), '2026-11-01')
  assert.equal(scheduledKey('weekly', at('2026-11-02T01:00:00+08:00')), '2026-W44')
  assert.equal(scheduledKey('monthly', at('2026-11-01T01:00:00+08:00')), '2026-10')
  assert.equal(scheduledKey('monthly', at('2027-01-01T01:00:00+08:00')), '2026-12')
  assert.equal(scheduledKey('weekly', at('2027-01-04T01:00:00+08:00')), '2026-W53')
})

function enabledTasks() {
  const cfg = normalizeSchedules()
  for (const scope of ['work','study']) for (const period of ['daily','weekly','monthly']) cfg[scope][period] = { enabled: true, cron: '* * * * *' }
  return cfg
}

test('all six tasks dispatch independently and daily reports precede summaries', async () => {
  const cfg = enabledTasks()
  const now = at('2026-11-01T01:00:00+08:00')
  const generated = []
  const saved = []
  const state = await runDueTasks(cfg, {}, now, {
    hasReport: async () => false,
    generate: async task => { generated.push(task); return { ok: true } },
    persist: async value => saved.push(value),
  })
  assert.deepEqual(generated.map(task => task.id), ['work:daily','study:daily','work:weekly','study:weekly','work:monthly','study:monthly'])
  assert.equal(generated[4].key, '2026-10')
  assert.equal(saved.length, 6)
  assert.deepEqual(dueTasks(cfg, state, now + 20_000), [])
  assert.equal(dueTasks(cfg, state, now + 60_000).length, 6)
})

test('existing drafts and generation errors do not suppress other jobs', async () => {
  const cfg = enabledTasks()
  const now = at('2026-11-01T01:00:00+08:00')
  const generated = []
  const state = await runDueTasks(cfg, {}, now, {
    hasReport: async task => task.id === 'work:daily',
    generate: async task => { generated.push(task.id); return task.id === 'study:daily' ? { ok: false, error: 'no-project' } : { ok: true } },
    persist: async () => {},
  })
  assert.equal(state.tasks['work:daily'].skipped, '2026-10-31')
  assert.equal(state.tasks['study:daily'].lastError, 'no-project')
  assert.ok(state.tasks['work:monthly'].lastRunAt)
  assert.equal(generated.length, 5)
  assert.equal(dueTasks(cfg, state, now).length, 0)
})

test('old minute deduplication applies only to the legacy work daily job', () => {
  const jobs = dueTasks(enabledTasks(), { lastAutoMinute: '2026-11-01T01:00' }, at('2026-11-01T01:00:00+08:00'))
  assert.equal(jobs.length, 5)
  assert.ok(!jobs.some(task => task.id === 'work:daily'))
  assert.ok(jobs.some(task => task.id === 'study:daily'))
})
