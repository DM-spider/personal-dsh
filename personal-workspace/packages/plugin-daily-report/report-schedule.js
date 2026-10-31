export const DEFAULT_CRONS = Object.freeze({ daily: '30 19 * * *', weekly: '0 1 * * 1', monthly: '0 1 1 * *' })
const SCOPES = ['work', 'study']
const PERIODS = ['daily', 'weekly', 'monthly']
const LIMITS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
const MINUTE = 60_000
const SHANGHAI_OFFSET = 8 * 60 * MINUTE

function expandField(text, min, max) {
  const values = new Set()
  for (const part of text.split(',')) {
    if (!/^([0-9]+(?:-[0-9]+)?|\*)(?:\/[0-9]+)?$/.test(part)) return null
    const [range, stride] = part.split('/')
    const step = stride === undefined ? 1 : Number(stride)
    if (!Number.isSafeInteger(step) || step < 1) return null
    let from = min
    let to = max
    if (range !== '*') {
      const bounds = range.split('-').map(Number)
      from = bounds[0]
      to = bounds.length > 1 ? bounds[1] : stride === undefined ? from : max
      if (from < min || to > max || from > to) return null
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values.size ? values : null
}

export function parseCron(text) {
  const fields = String(text || '').trim().split(/\s+/)
  if (fields.length !== 5) return null
  const sets = fields.map((field, index) => expandField(field, ...LIMITS[index]))
  if (sets.some(set => !set)) return null
  return { text: fields.join(' '), minute: sets[0], hour: sets[1], day: sets[2], month: sets[3], weekday: sets[4], dayWildcard: fields[2].startsWith('*'), weekWildcard: fields[4].startsWith('*') }
}

export function cronMatches(cron, time) {
  if (!cron) return false
  const at = new Date(Number(time) + SHANGHAI_OFFSET)
  if (!cron.minute.has(at.getUTCMinutes()) || !cron.hour.has(at.getUTCHours()) || !cron.month.has(at.getUTCMonth() + 1)) return false
  const weekday = at.getUTCDay()
  const dayHit = cron.day.has(at.getUTCDate())
  const weekHit = cron.weekday.has(weekday) || (weekday === 0 && cron.weekday.has(7))
  return !cron.dayWildcard && !cron.weekWildcard ? dayHit || weekHit : dayHit && weekHit
}

export function nextCronAt(text, now = Date.now()) {
  const cron = parseCron(text)
  if (!cron) return null
  const start = Math.floor(Number(now) / MINUTE) * MINUTE + MINUTE
  for (let minute = 0; minute < 366 * 24 * 60; minute += 1) {
    const time = start + minute * MINUTE
    if (cronMatches(cron, time)) return time
  }
  return null
}

/** Preserve the old work-daily task; every newly introduced task starts disabled. */
export function normalizeSchedules(raw = {}) {
  const schedules = {}
  for (const scope of SCOPES) {
    schedules[scope] = {}
    for (const period of PERIODS) {
      const legacy = scope === 'work' && period === 'daily' ? raw.schedule : null
      const task = raw.schedules?.[scope]?.[period] || legacy || {}
      const oldTime = /^([0-9]{2}):([0-9]{2})$/.exec(String(task.time || ''))
      const oldCron = oldTime ? `${Number(oldTime[2])} ${Number(oldTime[1])} * * *` : null
      const cron = parseCron(task.cron || oldCron || DEFAULT_CRONS[period])
      schedules[scope][period] = { enabled: Boolean(task.enabled), cron: cron ? cron.text : DEFAULT_CRONS[period] }
    }
  }
  return schedules
}

/** The existing 05:00 report cutoff also handles Monday/month-start overnight jobs. */
export function scheduledKey(period, now) {
  const at = new Date(Number(now) + SHANGHAI_OFFSET - 5 * 60 * MINUTE)
  const year = at.getUTCFullYear()
  const month = String(at.getUTCMonth() + 1).padStart(2, '0')
  if (period === 'monthly') return `${year}-${month}`
  if (period === 'daily') return `${year}-${month}-${String(at.getUTCDate()).padStart(2, '0')}`
  const thursday = new Date(Date.UTC(year, at.getUTCMonth(), at.getUTCDate()))
  thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7))
  const first = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4))
  first.setUTCDate(first.getUTCDate() + 3 - ((first.getUTCDay() + 6) % 7))
  const week = 1 + Math.round((thursday - first) / (7 * 86_400_000))
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

export function dueTasks(schedules, state, now) {
  const tasks = []
  const minute = String(Math.floor(Number(now) / MINUTE))
  // Daily tasks run first when several expressions fire together so summaries can use them.
  for (const period of PERIODS) for (const scope of SCOPES) {
    const task = schedules[scope][period]
    const id = `${scope}:${period}`
    if (!task.enabled || !cronMatches(parseCron(task.cron), now) || state.tasks?.[id]?.lastMinute === minute) continue
    if (id === 'work:daily' && !state.tasks?.[id] && state.lastAutoMinute) {
      const at = new Date(Number(now) + SHANGHAI_OFFSET)
      const oldMinute = `${at.toISOString().slice(0, 10)}T${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`
      if (state.lastAutoMinute === oldMinute) continue
    }
    tasks.push({ id, scope, period, minute, key: scheduledKey(period, now) })
  }
  return tasks
}

export async function runDueTasks(schedules, previousState, now, handlers) {
  let state = previousState || {}
  for (const task of dueTasks(schedules, state, now)) {
    let entry = { ...state.tasks?.[task.id], lastMinute: task.minute, lastKey: task.key }
    try {
      if (await handlers.hasReport(task)) {
        entry = { ...entry, skipped: task.key }
      } else {
        const result = await handlers.generate(task)
        if (!result?.ok) throw new Error(result?.message || result?.error || 'generation-failed')
        entry = { ...entry, lastRunAt: new Date(now).toISOString(), lastError: null }
      }
    } catch (error) {
      entry = { ...entry, lastError: String(error?.message || error).slice(0, 300), lastErrorAt: new Date(now).toISOString() }
    }
    state = { ...state, tasks: { ...state.tasks, [task.id]: entry } }
    await handlers.persist(state)
  }
  return state
}
