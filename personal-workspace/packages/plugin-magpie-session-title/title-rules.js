const heading = /^##\s+会话标题统一规范[^\r\n]*$/mu
const formatLine = /^- 命名格式：.*$/mu
const labelsLine = /^- 标准双字标签闭集.*$/mu
const labelToken = /`\[(\p{Script=Han}{2})\]`/gu
const titlePattern = /^\[(\p{Script=Han}{2})\] ([\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} +#./_·&-]*)$/u

export function parseTitleRules(markdown) {
  const start = heading.exec(markdown)
  if (!start) throw new Error('Magpie title rules heading is missing')

  const section = markdown.slice(start.index + start[0].length).split(/^#{1,2}\s/mu, 1)[0]
  const format = formatLine.exec(section)?.[0]
  const declaration = labelsLine.exec(section)
  const preferred = format?.match(/(\d+)\s*[~～–-]\s*(\d+)字核心词/u)
  const limit = format?.match(/上限\s*(\d+)字/u)
  const count = declaration?.[0].match(/(\d+)选1/u)
  const fallback = declaration?.[0].match(/兜底用\s*`\[(\p{Script=Han}{2})\]`/u)
  if (!preferred || !limit || !count || !fallback) {
    throw new Error('Magpie title format, length, or label declaration is incomplete')
  }

  // The indented bullets belong to the label declaration. Other client rules stay local.
  const rows = section.slice(declaration.index + declaration[0].length).trimStart()
    .split(/\r?\n(?=\S)/u, 1)[0]
  const labels = Array.from(rows.matchAll(labelToken), match => match[1])
  const allowed = new Set(labels)
  const maxLength = Number(limit[1])
  if (allowed.size !== labels.length || allowed.size !== Number(count[1]) || allowed.has(fallback[1])
    || Number(preferred[1]) < 1 || Number(preferred[1]) > Number(preferred[2])
    || Number(preferred[2]) > maxLength) {
    throw new Error('Magpie title labels or length limits are inconsistent')
  }
  allowed.add(fallback[1])
  return { prompt: [format, declaration[0], rows].join('\n'), allowed, maxLength }
}

export function validateTitle(title, { allowed, maxLength }) {
  const match = titlePattern.exec(title)
  if (!match || match[0] !== title || !allowed.has(match[1])) return false

  const core = match[2]
  if (core.endsWith(' ') || core.includes('  ')) return false
  // Count Unicode code points. Two half-width ASCII characters use one unit.
  let lengthInHalves = 0
  for (const character of core) lengthInHalves += character.codePointAt(0) <= 0x7f ? 1 : 2
  return lengthInHalves <= maxLength * 2
}
