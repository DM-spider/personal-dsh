// Five-field cron in Asia/Shanghai, shared by document archive and session sync.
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
