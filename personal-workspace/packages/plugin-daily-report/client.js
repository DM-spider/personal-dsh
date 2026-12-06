window.__ModuleLoader__.load({
  id: '@local/plugin-daily-report',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React

    const PANEL_KEY = 'daily-report'
    const STATUS_URL = '/report/status'
    const GENERATE_URL = '/report/generate'
    const CONFIG_URL = '/report/config'
    const REVISE_URL = '/report/revise'
    const ANNOTATIONS_URL = '/report/annotations'
    const ANNOTATION_INSPECT_REFS_URL = '/report/annotations/inspect-refs'
    const ANNOTATION_EDIT_URL = '/report/annotations/edit'
    const ANNOTATION_REMOVE_URL = '/report/annotations/remove'

    const PERIODS = [
      { key: 'daily', label: '日报' },
      { key: 'weekly', label: '周报' },
      { key: 'monthly', label: '月报' },
    ]
    const DEFAULT_CRONS = { daily: '30 19 * * *', weekly: '0 1 * * 1', monthly: '0 1 1 * *' }
    const ANNOTATION_NOTE_LIMIT = 2000
    const ANNOTATION_QUOTE_LIMIT = 600
    const ANNOTATION_BLOCK_LIMIT = 800

    const SOURCE_LABEL = { dsh: 'dsh', codex: 'Codex', claude: 'Claude', alma: 'Alma', opencode: 'OpenCode', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' }

    const SCOPES = [
      { key: 'work', label: '工作' },
      { key: 'study', label: '学习' },
      { key: 'project', label: '项目' },
    ]
    const INITIAL_SELECTION = { scope: 'work', period: 'daily', key: null }

    const { C, styles: BASE_STYLES, css: BASE_CSS, Switch, Notice } = createPanelUI(React)

    async function callJson(url, init) {
      try {
        const res = await fetch(url, init)
        const result = await res.json().catch(() => null)
        if (!res.ok) return { ...(result || {}), ok: false, error: (result && result.error) || 'http-' + res.status }
        return result || { ok: false, error: 'invalid-response' }
      } catch (error) {
        return { ok: false, error: 'network', message: String((error && error.message) || error) }
      }
    }

    function pointsTo(body) {
      return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }
    }

    /** 错误文案：优先用服务端说明，去掉重复前缀，技术错误给一句可行动的提示。 */
    function failureText(result, fallback) {
      const detail = String((result && (result.message || result.error)) || '')
      if (!detail) return fallback
      if (/^llm-empty/.test(detail)) return '模型没有返回内容，稍后再试一次。'
      return detail.startsWith(fallback) ? detail : fallback + '：' + detail
    }

    let reportWarm = null
    let reportAnnotationsWarm = []
    const isDefaultReport = result => result?.scope === INITIAL_SELECTION.scope
      && result?.period === INITIAL_SELECTION.period
      && result?.isCurrent !== false
    const reportWarmPromise = callJson(STATUS_URL + '?' + new URLSearchParams({
      scope: INITIAL_SELECTION.scope,
      period: INITIAL_SELECTION.period,
    }).toString()).then(result => {
      if (!result.ok) return null
      if (!reportWarm) {
        reportWarm = result
        reportAnnotationsWarm = Array.isArray(result.annotations) ? result.annotations : []
      }
      return reportWarm
    }).catch(() => null)

    function when(ms) {
      if (!ms) return '—'
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return '—'
      const now = new Date()
      const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
      if (date.toDateString() === now.toDateString()) return '今天 ' + clock
      const tomorrow = new Date(now)
      tomorrow.setDate(tomorrow.getDate() + 1)
      if (date.toDateString() === tomorrow.toDateString()) return '明天 ' + clock
      return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + clock
    }

    function elapsed(ms) {
      const value = Number(ms) || 0
      return value >= 1000 ? (value / 1000).toFixed(1) + ' s' : value + ' ms'
    }

    /** 批注匹配用的规范化：去掉列表符号、合并空白。 */
    function normalizeForMatch(value) {
      return String(value || '')
        .replace(/\r/g, '')
        .replace(/^[\s\u3000]*[-*+•·]\s+/gm, '')
        .replace(/^[\s\u3000]*\d+[.、)）]\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    function docRootOf(root) {
      return (root && root.querySelector && root.querySelector('.pw-rep-doc')) || root
    }

    /** 面板若挂在 shadow root 里，window.getSelection 可能拿不到，退回根节点的选区。 */
    function selectionOf(root) {
      const scope = root && typeof root.getRootNode === 'function' ? root.getRootNode() : null
      const local = scope && typeof scope.getSelection === 'function' ? scope.getSelection() : null
      if (local && typeof local.toString === 'function' && !local.isCollapsed) return local
      return window.getSelection()
    }

    function selectedTextRange(root) {
      if (!root) return null
      const container = docRootOf(root)
      const selection = selectionOf(root)
      if (!selection?.rangeCount || selection.isCollapsed) return null
      const range = selection.getRangeAt(0).cloneRange()
      if (!range.intersectsNode(container)) return null
      const bounds = container.ownerDocument.createRange()
      bounds.selectNodeContents(container)
      if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
        range.setStart(bounds.startContainer, bounds.startOffset)
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
        range.setEnd(bounds.endContainer, bounds.endOffset)
      }
      return range.collapsed || !range.toString().trim() ? null : range
    }

    function stampOf(iso) {
      const time = Date.parse(iso)
      return Number.isFinite(time) ? when(time) : ''
    }

    /** 批注输入框：Enter 保存、Shift+Enter 换行、Esc 取消；输入法组合期间不提交。 */
    function noteKeyDown(event, ready, save, cancel) {
      if (event.key === 'Escape') {
        event.preventDefault()
        cancel()
        return
      }
      if (event.key !== 'Enter' || event.shiftKey) return
      const native = event.nativeEvent
      if (native && (native.isComposing || native.keyCode === 229)) return
      if (!ready) return
      event.preventDefault()
      save()
    }


    /**
     * 找到批注原句所在的正文块。选区可能跨标题和下面的列表，此时整句不会出现在
     * 任何单个块里；退到最长可匹配前缀，滚到这段的起点，而不是误报「原句已不在」。
     */
    function quoteBlockOf(root, quote) {
      const container = docRootOf(root)
      const needle = normalizeForMatch(quote)
      if (!container || !needle) return null
      const blocks = Array.from(container.children)
      const texts = blocks.map((el) => normalizeForMatch(el.textContent))
      const exact = blocks.find((_, index) => texts[index].includes(needle))
      if (exact) return exact
      let best = null
      let bestLength = 0
      blocks.forEach((el, index) => {
        const text = texts[index]
        if (!text) return
        let low = 1
        let high = Math.min(needle.length, text.length)
        let found = 0
        while (low <= high) {
          const middle = (low + high) >> 1
          if (text.includes(needle.slice(0, middle))) {
            found = middle
            low = middle + 1
          } else {
            high = middle - 1
          }
        }
        if (found > bestLength) {
          bestLength = found
          best = el
        }
      })
      return bestLength >= 4 ? best : null
    }

    /** 从选区往前找最近的二级/三级标题，作为批注所在章节。 */
    function headingOf(node, root) {
      if (!node || !root) return ''
      const container = docRootOf(root)
      let el = node.nodeType === 3 ? node.parentElement : node
      while (el && el.parentElement && el.parentElement !== container) el = el.parentElement
      if (!el || el.parentElement !== container) return ''
      const children = Array.from(container.children)
      const start = children.indexOf(el)
      if (start < 0) return ''
      let h2 = ''
      let h3 = ''
      for (let index = start; index >= 0; index -= 1) {
        const md = children[index].getAttribute && children[index].getAttribute('data-md')
        if (!h3 && md === 'h3') h3 = children[index].textContent || ''
        if (md === 'h2') {
          h2 = children[index].textContent || ''
          break
        }
      }
      return [h2, h3].filter(Boolean).join(' / ').slice(0, 120)
    }

    function autoSizeTextarea(el) {
      if (!el) return
      el.style.height = 'auto'
      el.style.height = Math.max(48, Math.min(el.scrollHeight, 220)) + 'px'
    }

    /** 将用户输入、粘贴（含 file://）或访达多选路径按行拆分为干净路径列表。 */
    function parseRefPathLines(raw) {
      const out = []
      const seen = new Set()
      for (const line of String(raw || '').split(/\r?\n/)) {
        let value = line.trim()
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")) || (value.startsWith('“') && value.endsWith('”'))) {
          value = value.slice(1, -1).trim()
        }
        if (/^file:\/\//i.test(value)) {
          value = value.replace(/^file:\/\//i, '')
          if (/^localhost\//i.test(value)) value = value.slice('localhost'.length)
          try { value = decodeURIComponent(value) } catch (_error) {}
        }
        value = value.replace(/\\([ \t'"()[\]&;#])/g, '$1').trim()
        if (!value || seen.has(value)) continue
        seen.add(value)
        out.push(value)
      }
      return out
    }

    function extractTransferPaths(transfer) {
      if (!transfer) return []
      const found = []
      const files = transfer.files ? Array.from(transfer.files) : []
      for (const file of files) {
        if (file && typeof file.path === 'string' && file.path.trim()) found.push(file.path.trim())
      }
      const uriList = typeof transfer.getData === 'function' ? transfer.getData('text/uri-list') : ''
      if (uriList) found.push(...parseRefPathLines(uriList.split(/\r?\n/).filter(l => !l.trim().startsWith('#')).join('\n')))
      const text = typeof transfer.getData === 'function' ? (transfer.getData('text/plain') || transfer.getData('text') || '') : ''
      if (!found.length && text) found.push(...parseRefPathLines(text))
      return mergeRefPaths([], found)
    }

    function mergeRefPaths(existing, incoming) {
      const out = []
      const seen = new Set()
      for (const value of [...(existing || []), ...(incoming || [])]) {
        const cleaned = String(value || '').trim()
        if (!cleaned || seen.has(cleaned)) continue
        seen.add(cleaned)
        out.push(cleaned)
      }
      return out.slice(0, 20)
    }

    function baseNameOf(path) {
      const cleaned = String(path || '').replace(/[\\/]+$/, '')
      const parts = cleaned.split(/[\\/]/)
      return parts[parts.length - 1] || cleaned
    }

    /* --------------------------- 正文渲染 --------------------------- */

    function findQuoteMatch(value, needle) {
      const exact = value.indexOf(needle)
      if (exact >= 0) return { start: exact, length: needle.length }
      // 兼容复制/选区与原文在中英文间或连续空白上的微小差异（如 "AI 工作" vs "AI工作"）。
      const compact = String(needle || '').replace(/\s+/g, '')
      if (compact.length < 2 || compact.length > 400) return null
      const pattern = [...compact].map(ch => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')
      const match = new RegExp(pattern).exec(value)
      return match ? { start: match.index, length: match[0].length } : null
    }

    function tokenizeInline(text) {
      const parts = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter((part) => part !== '')
      return parts.map((part) => {
        if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return { kind: 'code', text: part.slice(1, -1) }
        if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return { kind: 'strong', text: part.slice(2, -2) }
        return { kind: 'text', text: part }
      })
    }

    function renderInlineTokens(tokens, ranges, onHighlightClick) {
      const activeRanges = Array.isArray(ranges) && ranges.length
        ? [...ranges].sort((a, b) => a.start - b.start || (b.active ? 1 : 0) - (a.active ? 1 : 0))
        : []
      let pos = 0
      return tokens.map((token, index) => {
        const tokenStart = pos
        const tokenEnd = pos + token.text.length
        pos = tokenEnd
        let content = token.text
        if (activeRanges.length && token.text) {
          const pieces = []
          let cursor = tokenStart
          let markIndex = 0
          for (const range of activeRanges) {
            if (range.end <= cursor || range.start >= tokenEnd) continue
            const segStart = Math.max(cursor, range.start)
            const segEnd = Math.min(tokenEnd, range.end)
            if (segStart > cursor) pieces.push(token.text.slice(cursor - tokenStart, segStart - tokenStart))
            pieces.push(
              h('mark', {
                key: 'm-' + index + '-' + (markIndex++) + '-' + range.id,
                className: 'pw-rep-mark',
                'data-note-id': range.id,
                'data-active': range.active ? '1' : '0',
                onClick: (event) => {
                  const sel = selectionOf(event.currentTarget)
                  if (sel && !sel.isCollapsed && sel.toString().trim()) return
                  onHighlightClick?.(range.id)
                },
              }, token.text.slice(segStart - tokenStart, segEnd - tokenStart)),
            )
            cursor = segEnd
          }
          if (pieces.length) {
            if (cursor < tokenEnd) pieces.push(token.text.slice(cursor - tokenStart))
            content = pieces
          }
        }
        if (token.kind === 'code') return h('code', { key: index, style: S.code }, content)
        if (token.kind === 'strong') return h('strong', { key: index, style: { fontWeight: 600 } }, content)
        return Array.isArray(content) ? h(React.Fragment, { key: index }, content) : content
      })
    }

    function inline(text, highlights, onHighlightClick) {
      const tokens = tokenizeInline(text)
      const plain = tokens.map((t) => t.text).join('')
      const ranges = []
      if (plain && Array.isArray(highlights) && highlights.length) {
        for (const item of highlights) {
          if (!item?.quote || item.quote.length < 2) continue
          const hit = findQuoteMatch(plain, item.quote)
          if (hit) ranges.push({ start: hit.start, end: hit.start + hit.length, id: item.id, active: item.active })
        }
      }
      return renderInlineTokens(tokens, ranges, onHighlightClick)
    }

    function Doc(props) {
      const lines = String(props.text || '').split(/\r?\n/)
      const highlights = Array.isArray(props.highlights) ? props.highlights : []
      const onHighlightClick = props.onHighlightClick
      const renderCellInline = (value) => inline(value, highlights, onHighlightClick)
      // 先解析块结构并映射批注区间，保证单行、跨行内格式（粗体/代码）与跨段落选区统一使用行内 <mark> 高亮。
      const blocks = []
      let table = null
      const flushTable = (key) => {
        if (!table || table.rows.length === 0) {
          table = null
          return
        }
        blocks.push({ kind: 'table', key: 'table-' + key, rows: table.rows })
        table = null
      }
      lines.forEach((line, index) => {
        const row = /^\s*\|(.+)\|\s*$/.exec(line)
        if (row) {
          const cells = row[1].split('|').map((cell) => cell.trim())
          if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) return
          if (!table) table = { rows: [] }
          table.rows.push(cells)
          return
        }
        if (table) flushTable(index)
        if (/^#\s/.test(line)) {
          const tokens = tokenizeInline(line.slice(2))
          blocks.push({ kind: 'h1', key: index, tokens, plain: tokens.map(t => t.text).join(''), prefix: '' })
        } else if (/^##\s/.test(line)) {
          const tokens = tokenizeInline(line.slice(3))
          blocks.push({ kind: 'h2', key: index, tokens, plain: tokens.map(t => t.text).join(''), prefix: '' })
        } else if (/^###\s/.test(line)) {
          const tokens = tokenizeInline(line.slice(4))
          blocks.push({ kind: 'h3', key: index, tokens, plain: tokens.map(t => t.text).join(''), prefix: '' })
        } else if (/^>\s?/.test(line)) {
          const tokens = tokenizeInline(line.replace(/^>\s?/, ''))
          blocks.push({ kind: 'quote', key: index, tokens, plain: tokens.map(t => t.text).join(''), prefix: '' })
        } else if (/^\s*[-*+•·]\s/.test(line)) {
          const indent = /^\s*/.exec(line)[0].length
          const tokens = tokenizeInline(line.replace(/^\s*[-*+•·]\s/, ''))
          blocks.push({ kind: 'bullet', key: index, indent, tokens, plain: tokens.map(t => t.text).join(''), prefix: '• ' })
        } else if (/^\s*\d+[.．、)）]\s*/.test(line)) {
          const marker = /^\s*(\d+)/.exec(line)[1]
          const tokens = tokenizeInline(line.replace(/^\s*\d+[.．、)）]\s*/, ''))
          blocks.push({ kind: 'ordered', key: index, marker, indented: /^\s{2,}/.test(line), tokens, plain: tokens.map(t => t.text).join(''), prefix: marker + '. ' })
        // 段落和标题已有间距，Markdown 空行不再额外叠加占位高度。
        } else if (!line.trim()) return
        else {
          const tokens = tokenizeInline(line)
          blocks.push({ kind: 'p', key: index, tokens, plain: tokens.map(t => t.text).join(''), prefix: '' })
        }
      })
      if (table) flushTable(lines.length)

      const blockRanges = new Map()
      const pushBlockRange = (blockIdx, range) => {
        if (range.end <= range.start) return
        const list = blockRanges.get(blockIdx)
        if (list) list.push(range)
        else blockRanges.set(blockIdx, [range])
      }
      if (highlights.length) {
        let fullPlain = ''
        const spans = []
        blocks.forEach((block, blockIdx) => {
          if (block.kind === 'table') return
          if (fullPlain) fullPlain += ' '
          const prefixStart = fullPlain.length
          if (block.prefix) fullPlain += block.prefix
          const bodyStart = fullPlain.length
          fullPlain += block.plain
          const bodyEnd = fullPlain.length
          spans.push({ blockIdx, prefixStart, bodyStart, bodyEnd, plain: block.plain })
        })
        for (const item of highlights) {
          const needle = String(item?.quote || '')
          if (needle.length < 2) continue
          let matched = false
          for (const span of spans) {
            const hit = findQuoteMatch(span.plain, needle)
            if (hit) {
              pushBlockRange(span.blockIdx, { start: hit.start, end: hit.start + hit.length, id: item.id, active: item.active })
              matched = true
              break
            }
          }
          if (!matched && fullPlain) {
            const stripped = needle.replace(/^\s*(?:\d+[.．、)）]|[-*+•·])\s*/, '')
            if (stripped.length >= 2 && stripped !== needle) {
              for (const span of spans) {
                const hit = findQuoteMatch(span.plain, stripped)
                if (hit) {
                  pushBlockRange(span.blockIdx, { start: hit.start, end: hit.start + hit.length, id: item.id, active: item.active })
                  matched = true
                  break
                }
              }
            }
          }
          if (!matched && fullPlain) {
            const hit = findQuoteMatch(fullPlain, needle)
            if (hit) {
              const hitStart = hit.start
              const hitEnd = hit.start + hit.length
              for (const span of spans) {
                if (span.bodyEnd <= hitStart || span.bodyStart >= hitEnd) continue
                const localStart = Math.max(0, hitStart - span.bodyStart)
                const localEnd = Math.min(span.plain.length, hitEnd - span.bodyStart)
                pushBlockRange(span.blockIdx, { start: localStart, end: localEnd, id: item.id, active: item.active })
              }
            }
          }
        }
      }

      const nodes = blocks.map((block, blockIdx) => {
        if (block.kind === 'table') {
          const [head, ...body] = block.rows
          return h(
            'table',
            { key: block.key, style: S.docTable },
            h('thead', null, h('tr', null, head.map((cell, index) => h('th', { key: index, style: S.docTh }, renderCellInline(cell))))),
            body.length > 0
              ? h(
                  'tbody',
                  null,
                  body.map((row, rowIndex) => h(
                    'tr',
                    { key: rowIndex },
                    row.map((cell, index) => h('td', { key: index, style: S.docTd }, renderCellInline(cell))),
                  )),
                )
              : null,
          )
        }
        const rendered = renderInlineTokens(block.tokens, blockRanges.get(blockIdx), onHighlightClick)
        if (block.kind === 'h1') return h('h2', { key: block.key, style: S.docH1, 'data-md': 'h1' }, rendered)
        if (block.kind === 'h2') return h('h3', { key: block.key, style: S.docH2, 'data-md': 'h2' }, rendered)
        if (block.kind === 'h3') return h('h4', { key: block.key, style: S.docH3, 'data-md': 'h3' }, rendered)
        if (block.kind === 'quote') return h('div', { key: block.key, style: S.docQuote }, rendered)
        if (block.kind === 'bullet') {
          return h(
            'div',
            { key: block.key, style: { ...S.docBullet, paddingLeft: block.indent >= 2 ? 18 : 0 } },
            h('span', { style: S.bullet, 'aria-hidden': true }, '•'),
            h('span', { style: S.docBulletText }, rendered),
          )
        }
        if (block.kind === 'ordered') {
          return h(
            'div',
            { key: block.key, style: { ...S.docBullet, paddingLeft: block.indented ? 18 : 0 } },
            h('span', { style: S.bulletNumber }, block.marker + '.'),
            h('span', { style: S.docBulletText }, rendered),
          )
        }
        return h('p', { key: block.key, style: S.docP }, rendered)
      })
      return h('div', { style: S.doc, className: 'pw-rep-doc' }, nodes)
    }

    function Chevron({ dir }) {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: dir === 'left' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    const SETTINGS_TABS = [
      { key: 'scopes', label: '扫描目录' },
      { key: 'project-reports', label: '项目周报' },
      { key: 'names', label: '名称映射' },
      { key: 'schedules', label: '定时' },
      { key: 'io', label: '来源与存储' },
    ]

    const ReportDocument = React.memo(Doc)

    /* ---------------------------- 面板 ---------------------------- */

    function Workbench() {
      const initialTarget = useRef(reportWarm ? { ...INITIAL_SELECTION, key: reportWarm.key } : INITIAL_SELECTION)
      const [{ scope, period, key }, setSelection] = useState(initialTarget.current)
      const [status, setStatus] = useState(reportWarm)
      const [busy, setBusy] = useState('')
      const [loading, setLoading] = useState(!reportWarm)
      const [note, setNote] = useState(null)
      const [metaOpen, setMetaOpen] = useState(false)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [settingsTab, setSettingsTab] = useState('scopes')
      const [newSource, setNewSource] = useState('')
      const [newOutput, setNewOutput] = useState('')
      const [newWorkPath, setNewWorkPath] = useState('')
      const [newStudyPath, setNewStudyPath] = useState('')
      const [newProjectReportPath, setNewProjectReportPath] = useState('')
      const [savingReportNames, setSavingReportNames] = useState(false)
      const [reportNameDrafts, setReportNameDrafts] = useState({})
      const [cronDrafts, setCronDrafts] = useState({})
      const [annotations, setAnnotations] = useState(reportAnnotationsWarm)
      const [showHistory, setShowHistory] = useState(false)
      const [annotationDraft, setAnnotationDraft] = useState(null)
      const [annotationNote, setAnnotationNote] = useState('')
      const [annotationRefs, setAnnotationRefs] = useState([])
      const [annotationRefInput, setAnnotationRefInput] = useState('')
      const [annotationOpen, setAnnotationOpen] = useState(false)
      const [annotationEditing, setAnnotationEditing] = useState(null)
      const [annotationConfirm, setAnnotationConfirm] = useState(null)
      const [annotationBusy, setAnnotationBusy] = useState(false)
      const [annotationError, setAnnotationError] = useState(null)
      const [editError, setEditError] = useState(null)
      const [selectionPop, setSelectionPop] = useState(null)
      const [activeAnnotationId, setActiveAnnotationId] = useState(null)
      const [dirPicker, setDirPicker] = useState(null)
      const [editorExpandedDir, setEditorExpandedDir] = useState(null)
      const [editorDirSelections, setEditorDirSelections] = useState({})
      const [refMetaMap, setRefMetaMap] = useState({})
      const previewRef = useRef(null)
      const railRef = useRef(null)
      const inlineStageRef = useRef(null)
      const layoutRafRef = useRef(0)
      const layoutFnRef = useRef(null)
      const composerRef = useRef(null)
      const workRootsRef = useRef(null)
      const studyRootsRef = useRef(null)
      const projectReportAddRef = useRef(null)
      const restoreRootFocus = useRef('')
      const restoreProjectReportFocus = useRef(false)
      const settingsButtonRef = useRef(null)
      const drawerCloseRef = useRef(null)
      const addButtonRef = useRef(null)
      const returnFocusRef = useRef('')
      const scrollRailRef = useRef(false)
      const alive = useRef(true)
      const requested = useRef(initialTarget.current)
      const displayed = useRef(initialTarget.current)
      const reading = useRef(false)
      const operating = useRef(false)
      const loadSequence = useRef(0)
      const annotationLoadSequence = useRef(0)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      useEffect(() => {
        if (status) return undefined
        let cancelled = false
        reportWarmPromise.then(result => {
          if (!result || cancelled || !alive.current) return
          if (requested.current !== INITIAL_SELECTION || displayed.current !== INITIAL_SELECTION) return
          const next = { ...INITIAL_SELECTION, key: result.key }
          requested.current = next
          displayed.current = next
          setSelection(next)
          setStatus(result)
          setAnnotations(Array.isArray(result.annotations) ? result.annotations : [])
          setLoading(false)
        })
        return () => { cancelled = true }
      }, [status])

      const say = useCallback((tone, text, area) => setNote({ tone, text, area }), [])

      useEffect(() => {
        if (!note || note.tone === 'err') return
        const timer = window.setTimeout(() => setNote((current) => current === note ? null : current), 4000)
        return () => window.clearTimeout(timer)
      }, [note])

      const load = useCallback(async (target = requested.current, navigate = false, onCommit) => {
        if (target !== requested.current) return null
        const sequence = ++loadSequence.current
        const annotationSequence = annotationLoadSequence.current
        reading.current = true
        if (navigate) setLoading(true)
        try {
          const query = new URLSearchParams({ scope: target.scope, period: target.period })
          if (target.key) query.set('key', target.key)
          if (target.scope === 'project' && target.project) query.set('project', target.project)
          const result = await callJson(STATUS_URL + '?' + query.toString())
          if (!alive.current || target !== requested.current || sequence !== loadSequence.current) return null
          if (!result.ok) {
            requested.current = displayed.current
            say('err', failureText(result, '读取失败'))
            return null
          }
          // 项目空间首次打开或项目被移除后，默认选中第一个项目。
          if (target.scope === 'project' && !result.project) {
            const first = result.config?.projectReports?.[0]
            if (first) {
              const retarget = { ...target, project: first.path, key: result.key }
              requested.current = retarget
              return load(retarget, navigate, onCommit)
            }
          }
          const previous = displayed.current
          const scopeChanged = target.scope !== previous.scope
          const selectedProject = target.scope === 'project' ? result.project?.path || '' : null
          const projectChanged = target.scope === 'project' && selectedProject !== (previous.project || '')
          const changed = scopeChanged || target.period !== previous.period || result.key !== previous.key || projectChanged
          const next = changed ? { ...target, key: result.key, ...(target.scope === 'project' ? { project: selectedProject } : {}) } : previous
          requested.current = next
          displayed.current = next
          // 将期间选择与正文一起提交，读取期间保留原来的完整视图。
          setSelection(next)
          setStatus(result)
          if (isDefaultReport(result)) reportWarm = result
          if (Array.isArray(result.annotations) && (changed || annotationSequence === annotationLoadSequence.current)) {
            ++annotationLoadSequence.current
            if (isDefaultReport(result)) reportAnnotationsWarm = result.annotations
            setAnnotations(result.annotations)
          } else if (changed) {
            ++annotationLoadSequence.current
            setAnnotations([])
          }
          if (changed) {
            returnFocusRef.current = ''
            setShowHistory(false)
            setAnnotationDraft(null)
            setAnnotationNote('')
            setAnnotationRefs([])
            setAnnotationRefInput('')
            setAnnotationOpen(false)
            setAnnotationEditing(null)
            setAnnotationConfirm(null)
            setAnnotationError(null)
            setEditError(null)
            setSelectionPop(null)
            setActiveAnnotationId(null)
            setDirPicker(null)
            setEditorExpandedDir(null)
            setEditorDirSelections({})
          }
          onCommit?.()
          return result
        } finally {
          if (alive.current && sequence === loadSequence.current) {
            reading.current = false
            setLoading(false)
          }
        }
      }, [say])

      const loadAnnotations = useCallback(async () => {
        const sequence = ++annotationLoadSequence.current
        const target = displayed.current
        const query = new URLSearchParams({ scope: target.scope, period: target.period })
        if (target.key) query.set('key', target.key)
        if (target.scope === 'project' && target.project) query.set('project', target.project)
        const result = await callJson(ANNOTATIONS_URL + '?' + query.toString())
        if (!alive.current || target !== displayed.current || sequence !== annotationLoadSequence.current) return
        if (!result || !result.ok || !Array.isArray(result.items)) return
        if (reportWarm && reportWarm.isCurrent !== false && target.scope === reportWarm.scope && target.period === reportWarm.period
          && (!target.key || target.key === reportWarm.key)) reportAnnotationsWarm = result.items
        setAnnotations(result.items)
      }, [])

      const focusPreview = useCallback(() => {
        const node = previewRef.current
        if (node && typeof node.focus === 'function') node.focus({ preventScroll: true })
      }, [])

      const flashQuote = useCallback((quote) => {
        const root = previewRef.current
        if (!root) return
        const hit = quoteBlockOf(root, quote)
        if (!hit) {
          say('warn', '原句已不在当前稿')
          return
        }
        const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (typeof hit.scrollIntoView === 'function') hit.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
        hit.style.transition = 'background 220ms ease'
        hit.style.background = 'rgba(37, 99, 235, 0.14)'
        window.setTimeout(() => { hit.style.background = '' }, 1600)
      }, [say])

      const captureSelection = useCallback(event => {
        if (annotationOpen || busy || loading || annotationBusy) return
        if (event?.target?.closest?.('.pw-rep-comment-pop')) return
        const root = previewRef.current
        const range = selectedTextRange(root)
        if (!range) return
        const anchor = range.startContainer
        const quote = range.toString().replace(/\s+/g, ' ').trim().slice(0, ANNOTATION_QUOTE_LIMIT)
        let block = anchor.nodeType === 3 ? anchor.parentElement : anchor
        const container = docRootOf(root)
        while (block && block.parentElement && block.parentElement !== container) block = block.parentElement
        const blockText = block && block !== container ? String(block.textContent || '').replace(/\s+/g, ' ').trim().slice(0, ANNOTATION_BLOCK_LIMIT) : ''
        const rect = range.getBoundingClientRect()
        const wrap = root.parentElement
        if (wrap) {
          const box = wrap.getBoundingClientRect()
          const width = 58
          let left = rect.right - box.left + 8
          if (left + width > box.width - 4) left = Math.max(8, box.width - width - 4)
          const top = Math.max(4, Math.min(rect.top - box.top + (rect.height - 26) / 2, box.height - 30))
          setSelectionPop({ top, left })
        }
        const stage = inlineStageRef.current
        const anchorTop = stage ? Math.max(0, Math.round(rect.top - stage.getBoundingClientRect().top)) : 0
        setAnnotationDraft({ kind: 'inline', quote, blockText, heading: headingOf(anchor, root), sha: status && status.sha, reportId: status && status.reportId, anchorTop })
        setAnnotationNote('')
        setAnnotationRefs([])
        setAnnotationRefInput('')
        setEditorExpandedDir(null)
        setEditorDirSelections({})
        setAnnotationError(null)
        setEditError(null)
        setAnnotationOpen(false)
        setAnnotationEditing(null)
        setAnnotationConfirm(null)
      }, [annotationOpen, busy, loading, annotationBusy, status])

      const startOverall = useCallback(() => {
        setAnnotationDraft({ kind: 'overall', quote: '', blockText: '', heading: '', sha: status && status.sha, reportId: status && status.reportId })
        setAnnotationNote('')
        setAnnotationRefs([])
        setAnnotationRefInput('')
        setEditorExpandedDir(null)
        setEditorDirSelections({})
        setAnnotationError(null)
        setAnnotationOpen(true)
        setAnnotationEditing(null)
        setSelectionPop(null)
      }, [status])

      const closeAnnotation = useCallback((returnToQuote) => {
        const quote = annotationDraft && annotationDraft.kind === 'inline' ? annotationDraft.quote : ''
        returnFocusRef.current = annotationDraft ? annotationDraft.kind : 'inline'
        setAnnotationDraft(null)
        setAnnotationNote('')
        setAnnotationRefs([])
        setAnnotationRefInput('')
        setEditorExpandedDir(null)
        setEditorDirSelections({})
        setAnnotationError(null)
        setAnnotationOpen(false)
        setSelectionPop(null)
        if (quote && returnToQuote) flashQuote(quote)
      }, [annotationDraft, flashQuote])
      const cancelAnnotation = useCallback(() => closeAnnotation(true), [closeAnnotation])

      const inspectEditorRefs = useCallback(async (paths, mode, autoExpandDir = false) => {
        const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
        if (!list.length) return
        const result = await callJson(ANNOTATION_INSPECT_REFS_URL, pointsTo({ refPaths: list }))
        if (!alive.current || !result?.ok || !Array.isArray(result.refs)) return
        setRefMetaMap(current => {
          const next = { ...current }
          for (const ref of result.refs) {
            if (ref.raw) next[ref.raw] = ref
            if (ref.path) next[ref.path] = ref
          }
          return next
        })
        if (autoExpandDir) {
          const dirRef = result.refs.find(ref => ref.kind === 'dir' && ref.readable && Array.isArray(ref.files) && ref.files.length > 0)
          if (dirRef) {
            const key = dirRef.raw || dirRef.path
            setEditorDirSelections(current => (
              Object.hasOwn(current, key) ? current : { ...current, [key]: dirRef.files.map(f => f.path) }
            ))
            setEditorExpandedDir({ mode, refKey: key })
          }
        }
      }, [])

      const resolveEditorRefPaths = useCallback((paths, extraInput) => {
        const merged = mergeRefPaths(paths, parseRefPathLines(extraInput))
        const finalList = []
        for (const entry of merged) {
          const meta = refMetaMap[entry]
          const chosen = editorDirSelections[entry] || (meta && editorDirSelections[meta.path])
          if (meta && meta.kind === 'dir' && Array.isArray(meta.files) && Array.isArray(chosen)) {
            if (chosen.length === 0) continue
            if (chosen.length < meta.files.length) finalList.push(...chosen)
            else finalList.push(entry)
          } else {
            finalList.push(entry)
          }
        }
        return mergeRefPaths([], finalList)
      }, [refMetaMap, editorDirSelections])

      // 浮层关闭后把焦点还回去：整体批注回到按钮，句级批注回到正文。
      useEffect(() => {
        if (annotationOpen || annotationBusy || busy || loading) return
        const kind = returnFocusRef.current
        if (!kind) return
        if (kind === 'overall') {
          const button = addButtonRef.current
          if (!button || button.disabled) return
          returnFocusRef.current = ''
          button.focus({ preventScroll: true })
          return
        }
        returnFocusRef.current = ''
        focusPreview()
      }, [annotationOpen, annotationBusy, busy, loading, focusPreview])

      const cancelEdit = useCallback(() => {
        setAnnotationEditing(null)
        setEditorExpandedDir(null)
        setEditorDirSelections({})
        setEditError(null)
        focusPreview()
      }, [focusPreview])

      const saveAnnotation = useCallback(async () => {
        const draft = annotationDraft
        const note = annotationNote.trim()
        if (!draft || !note || annotationBusy || requested.current !== displayed.current) return
        const refPaths = resolveEditorRefPaths(annotationRefs, annotationRefInput)
        const target = requested.current
        setAnnotationBusy(true)
        setAnnotationError(null)
        try {
          const result = await callJson(ANNOTATIONS_URL, pointsTo({
            scope: requested.current.scope,
            period: requested.current.period,
            key: requested.current.key,
            project: requested.current.project,
            kind: draft.kind,
            quote: draft.quote,
            blockText: draft.blockText,
            heading: draft.heading,
            sha: draft.sha,
            reportId: draft.reportId,
            note,
            ...(refPaths.length ? { refPaths } : {}),
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            setAnnotationError((result && result.message) || '批注保存失败，请重试')
            return
          }
          if (result.warning) say('warn', result.warning)
          scrollRailRef.current = { kind: draft.kind, id: result.item?.id || '' }
          await loadAnnotations()
          if (alive.current && target === requested.current) closeAnnotation(false)
        } finally {
          setAnnotationBusy(false)
        }
      }, [annotationBusy, annotationDraft, annotationNote, annotationRefs, annotationRefInput, resolveEditorRefPaths, closeAnnotation, loadAnnotations, say])

      const applyDirPicker = useCallback(async (item, ref, selectedPaths) => {
        if (!item || !ref || !selectedPaths.length || annotationBusy || requested.current !== displayed.current) return
        const existing = Array.isArray(item.refPaths) ? item.refPaths : []
        const kept = existing.filter(p => p !== ref.path && p !== ref.raw)
        const nextRefPaths = mergeRefPaths(kept, selectedPaths)
        const target = requested.current
        setAnnotationBusy(true)
        try {
          const result = await callJson(ANNOTATION_EDIT_URL, pointsTo({
            scope: target.scope,
            period: target.period,
            key: target.key,
            project: target.project,
            id: item.id,
            refPaths: nextRefPaths,
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            say('err', (result && result.message) || '更新参考文档失败，请重试')
            return
          }
          setDirPicker(null)
          await loadAnnotations()
        } finally {
          if (alive.current) setAnnotationBusy(false)
        }
      }, [annotationBusy, loadAnnotations, say])

      const saveAnnotationEdit = useCallback(async () => {
        if (!annotationEditing || annotationBusy || requested.current !== displayed.current) return
        const note = annotationEditing.note.trim()
        if (!note) return
        const refPaths = resolveEditorRefPaths(annotationEditing.refPaths, annotationEditing.refInput)
        const target = requested.current
        setAnnotationBusy(true)
        setEditError(null)
        try {
          const result = await callJson(ANNOTATION_EDIT_URL, pointsTo({
            scope: requested.current.scope,
            period: requested.current.period,
            key: requested.current.key,
            project: requested.current.project,
            id: annotationEditing.id,
            note,
            refPaths,
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            setEditError((result && result.message) || '批注修改失败，请重试')
            return
          }
          if (result.warning) say('warn', result.warning)
          setAnnotationEditing(null)
          setEditorExpandedDir(null)
          setEditorDirSelections({})
          focusPreview()
          await loadAnnotations()
        } finally {
          setAnnotationBusy(false)
        }
      }, [annotationBusy, annotationEditing, resolveEditorRefPaths, focusPreview, loadAnnotations, say])

      const removeAnnotation = useCallback(async (item) => {
        if (requested.current !== displayed.current) return
        if (annotationConfirm !== item.id) {
          setAnnotationConfirm(item.id)
          return
        }
        const target = requested.current
        setAnnotationBusy(true)
        try {
          const result = await callJson(ANNOTATION_REMOVE_URL, pointsTo({
            scope: requested.current.scope,
            period: requested.current.period,
            key: requested.current.key,
            project: requested.current.project,
            id: item.id,
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            say('err', (result && result.message) || '批注删除失败')
            return
          }
          setAnnotationConfirm(null)
          if (annotationEditing && annotationEditing.id === item.id) setAnnotationEditing(null)
          setEditError(null)
          if (result.warning) say('warn', result.warning)
          await loadAnnotations()
          focusPreview()
        } finally {
          setAnnotationBusy(false)
        }
      }, [annotationConfirm, annotationEditing, loadAnnotations, say, focusPreview])

      useEffect(() => {
        if (!status?.hasReport || Array.isArray(status.annotations)) return
        loadAnnotations()
      }, [loadAnnotations, scope, period, key, status?.hasReport, status?.sha, status?.reportId, status?.annotations])

      useLayoutEffect(() => {
        if (railRef.current) railRef.current.scrollTop = 0
      }, [scope, period, key])

      useEffect(() => {
        document.addEventListener('mouseup', captureSelection)
        return () => document.removeEventListener('mouseup', captureSelection)
      }, [captureSelection])

      // 选区没了，浮出的「批注」按钮也应该跟着消失。
      useEffect(() => {
        const handleSelectionChange = () => {
          if (annotationOpen) return
          if (selectedTextRange(previewRef.current)) return
          setSelectionPop(null)
          setAnnotationDraft(null)
          setAnnotationNote('')
        }
        document.addEventListener('selectionchange', handleSelectionChange)
        return () => document.removeEventListener('selectionchange', handleSelectionChange)
      }, [annotationOpen])

      useEffect(() => {
        load(requested.current, !reportWarm)
      }, [load])

      useEffect(() => {
        const timer = window.setInterval(() => {
          if (!reading.current && !operating.current && !annotationBusy && !annotationOpen && !annotationEditing) load()
        }, 30_000)
        return () => window.clearInterval(timer)
      }, [load, annotationBusy, annotationOpen, annotationEditing])

      const navigate = useCallback((target) => {
        requested.current = target
        setNote(null)
        load(target, true)
      }, [load])

      const switchPeriod = useCallback((next) => {
        const current = requested.current
        if (current.scope === 'project' || next === current.period) return
        navigate({ ...current, period: next, key: null })
      }, [navigate])

      const switchScope = useCallback((next) => {
        const current = requested.current
        if (next === current.scope) return
        if (next === 'project') {
          navigate({ ...current, scope: next, period: 'weekly', project: current.project || '', key: null })
          return
        }
        navigate({ ...current, scope: next, period: current.period || 'daily', key: null })
      }, [navigate])

      const selectProject = useCallback((path) => {
        const current = requested.current
        if (current.scope !== 'project' || path === current.project) return
        navigate({ ...current, period: 'weekly', project: path, key: null })
      }, [navigate])

      const move = useCallback((delta) => {
        if (!status || loading) return
        const next = delta < 0 ? status.prevKey : status.nextKey
        if (!next) return
        navigate({ ...requested.current, key: next })
      }, [loading, navigate, status])

      const generate = useCallback(async () => {
        if (operating.current || loading) return
        operating.current = true
        const target = requested.current
        ++loadSequence.current
        reading.current = false
        setBusy('generate')
        setNote(null)
        try {
          const result = await callJson(GENERATE_URL, pointsTo({ ...target }))
          if (!alive.current || target !== requested.current) return
          if (!result.ok) {
            const guidance = {
              'no-project': '请先添加项目路径，再生成报告。',
              'no-project-daily': '本周工作日报中没有该项目的记录。',
              'no-daily': '本期暂无可汇总的日报，请先生成日报。',
              'no-output': '请先设置报告保存位置。',
            }[result.error]
            say(guidance ? 'warn' : 'err', guidance ? (result.message || guidance) : failureText(result, '生成失败'))
            return
          }
          await load(target)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [key, load, loading, period, say, scope])

      const revise = useCallback(async () => {
        if (operating.current || loading || annotationBusy || annotationOpen || annotationEditing) return
        const target = requested.current
        operating.current = true
        ++loadSequence.current
        reading.current = false
        setBusy('revise')
        setNote(null)
        try {
          const result = await callJson(REVISE_URL, pointsTo({ ...target, sha: status && status.sha, reportId: status && status.reportId }))
          if (!alive.current || target !== requested.current) return
          if (!result.ok) { say(result.error === 'no-change' ? 'warn' : 'err', result.message || '修改失败，原文和批注已保留'); return }
          if (result.warning) say('warn', result.warning)
          await load(target)
          await loadAnnotations()
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [loading, annotationBusy, annotationOpen, annotationEditing, status, say, load, loadAnnotations])

      const reopenAnnotation = useCallback(async (item) => {
        if (annotationBusy || operating.current || requested.current !== displayed.current) return
        const target = requested.current
        setAnnotationBusy(true)
        try {
          const result = await callJson(ANNOTATION_EDIT_URL, pointsTo({ ...target, id: item.id, status: 'open' }))
          if (!alive.current || target !== requested.current) return
          if (!result.ok) { say('err', result.message || '操作失败'); return }
          await loadAnnotations()
        } finally { if (alive.current) setAnnotationBusy(false) }
      }, [annotationBusy, loadAnnotations, say])

      const patchConfig = useCallback(async (patch, area, onCommit) => {
        if (operating.current || loading) return false
        operating.current = true
        ++loadSequence.current
        reading.current = false
        setBusy('config')
        try {
          const result = await callJson(CONFIG_URL, pointsTo(patch))
          if (!alive.current) return false
          if (!result.ok) {
            say('err', result.error === 'bad-cron' ? (result.message || 'cron 表达式不合法') : failureText(result, '设置失败'), area)
            return false
          }
          const refreshed = await load(requested.current, false, () => {
            onCommit?.()
            if (area) setNote(current => current?.area === area ? null : current)
          })
          if (!refreshed && area === 'report-names') say('warn', '名称已保存，刷新页面可查看最新设置。', area)
          return Boolean(refreshed)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [load, loading, say])

      const config = status?.config || {}
      const projectReports = config.projectReports || []
      const currentProject = status?.project || null
      const sources = config.sources || []
      const outputs = config.outputs || []
      const scopeLabel = scope === 'study' ? '学习' : scope === 'project' ? '项目' : '工作'
      const savedProjectRoots = config.projectRoots?.[scope]
      const projectRoots = savedProjectRoots || []
      const workRoots = config.projectRoots?.work || []
      const studyRoots = config.projectRoots?.study || []
      const hasLegacyProjects = !savedProjectRoots && config.projects?.some(item => item.scope === scope)
      const hasLegacyWork = !config.projectRoots?.work && config.projects?.some(item => item.scope === 'work')
      const hasLegacyStudy = !config.projectRoots?.study && config.projects?.some(item => item.scope === 'study')
      const hasProjects = projectRoots.length > 0 || hasLegacyProjects
      const blocked = Boolean(busy) || loading
      const reportNames = config.reportNames || status?.reportNames || {}
      const rawNamingList = Array.isArray(config.allNamingProjects)
        ? config.allNamingProjects
        : Array.isArray(config.namingProjects ?? status?.namingProjects)
          ? (config.namingProjects ?? status?.namingProjects)
          : null

      const projectReportKeys = new Set(projectReports.map(item => 'folder:' + String(item.sourceName || '').normalize('NFC').trim().toLowerCase()))
      const namingMap = new Map()
      for (const item of projectReports) {
        const k = 'folder:' + String(item.sourceName || '').normalize('NFC').trim().toLowerCase()
        namingMap.set(k, {
          key: k,
          sourceName: item.sourceName,
          name: item.name,
          path: item.path,
          scopes: ['work'],
        })
      }
      for (const item of Array.isArray(rawNamingList) ? rawNamingList : []) {
        const scopes = Array.isArray(item.scopes) ? item.scopes.filter(tag => tag === 'work' || tag === 'study') : []
        const existing = namingMap.get(item.key)
        if (existing) {
          if (!existing.path && item.path) existing.path = item.path
          for (const tag of scopes) if (!existing.scopes.includes(tag)) existing.scopes.push(tag)
        } else {
          namingMap.set(item.key, {
            key: item.key,
            sourceName: item.sourceName,
            name: item.name,
            path: item.path || '',
            scopes,
          })
        }
      }
      const namingRows = [...namingMap.values()]
        .sort((left, right) => left.sourceName.localeCompare(right.sourceName, 'zh-CN'))
        .map(project => {
          const effectiveName = project.name === project.sourceName ? '' : project.name || ''
          const saved = Object.hasOwn(reportNames, project.key) ? reportNames[project.key] : effectiveName
          const value = Object.hasOwn(reportNameDrafts, project.key) ? reportNameDrafts[project.key] : saved
          return { ...project, saved, value }
        })
      const workNamingRows = namingRows.filter(row => row.scopes.includes('work') || !row.scopes.includes('study'))
      const studyNamingRows = namingRows.filter(row => row.scopes.includes('study'))
      const workReportCandidates = workNamingRows.filter(row => row.path && !projectReportKeys.has(row.key))
      const reportNameChanges = namingRows.filter(row => row.value.trim() !== row.saved)
      const reportNamesBlocked = blocked || annotationOpen || annotationEditing || annotationBusy || !status
      const navigating = Boolean(status) && loading && !busy
      const preservingControls = Boolean(status) && (busy === 'config' || (loading && !busy))
      const projectReady = scope !== 'project' || Boolean(currentProject)
      const generateUnavailable = Boolean(annotationBusy || annotationOpen || annotationEditing || !status
        || (!projectReady) || (period === 'daily' && scope !== 'project' && !hasProjects))
      const primaryMuted = Boolean(busy) || generateUnavailable

      const openSettings = useCallback((tab) => {
        setSettingsTab(tab || (scope === 'project' ? 'project-reports' : 'scopes'))
        setSettingsOpen(true)
      }, [scope])

      const closeSettings = useCallback(() => {
        setSettingsOpen(false)
        window.requestAnimationFrame(() => {
          settingsButtonRef.current?.focus({ preventScroll: true })
        })
      }, [])

      useEffect(() => {
        if (!settingsOpen) return
        drawerCloseRef.current?.focus({ preventScroll: true })
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !event.isComposing) {
            event.preventDefault()
            closeSettings()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [settingsOpen, closeSettings])

      useLayoutEffect(() => {
        if (blocked || !restoreRootFocus.current) return
        const target = restoreRootFocus.current
        restoreRootFocus.current = ''
        const container = target === 'study' ? studyRootsRef.current : workRootsRef.current
        container?.querySelector('input')?.focus({ preventScroll: true })
      }, [blocked])

      useLayoutEffect(() => {
        if (blocked || !restoreProjectReportFocus.current) return
        restoreProjectReportFocus.current = false
        projectReportAddRef.current?.querySelector('input')?.focus({ preventScroll: true })
      }, [blocked])

      const scheduleValueOf = (rowKey, fallbackCron) => (
        Object.hasOwn(cronDrafts, rowKey) ? cronDrafts[rowKey] : fallbackCron
      )

      const toggleTaskSchedule = useCallback((rowKey, target, task) => {
        const cron = String(Object.hasOwn(cronDrafts, rowKey) ? cronDrafts[rowKey] : task.cron).trim().replace(/\s+/g, ' ')
        patchConfig({ schedule: { ...target, cron, enabled: !task.enabled } }, 'schedule', () => {
          setCronDrafts(current => {
            if (!Object.hasOwn(current, rowKey)) return current
            const next = { ...current }
            delete next[rowKey]
            return next
          })
        })
      }, [cronDrafts, patchConfig])

      const commitTaskCron = useCallback((rowKey, target, task) => {
        const value = String(Object.hasOwn(cronDrafts, rowKey) ? cronDrafts[rowKey] : task.cron).trim().replace(/\s+/g, ' ')
        if (value === task.cron) return
        patchConfig({ schedule: { ...target, cron: value } }, 'schedule', () => {
          setCronDrafts(current => {
            if (!Object.hasOwn(current, rowKey)) return current
            const next = { ...current }
            delete next[rowKey]
            return next
          })
        })
      }, [cronDrafts, patchConfig])

      const addSource = useCallback(async () => {
        const path = newSource.trim()
        if (!path) return
        const list = sources.map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        list.push({ path })
        await patchConfig({ sources: list }, 'sources', () => {
          setNewSource((current) => current.trim() === path ? '' : current)
        })
      }, [newSource, patchConfig, sources])

      const removeSource = useCallback((target) => {
        const list = sources
          .filter((item) => item.id !== target.id)
          .map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        patchConfig({ sources: list }, 'sources')
      }, [patchConfig, sources])

      const addDshSource = useCallback(() => {
        const list = sources.map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        list.push({ kind: 'dsh' })
        patchConfig({ sources: list }, 'sources')
      }, [patchConfig, sources])

      const addOutput = useCallback(async () => {
        const path = newOutput.trim()
        if (!path) return
        const list = outputs.map((item) => item.path)
        list.push(path)
        await patchConfig({ outputs: list }, 'outputs', () => {
          setNewOutput((current) => current.trim() === path ? '' : current)
        })
      }, [newOutput, outputs, patchConfig])

      const removeOutput = useCallback((target) => {
        const list = outputs.filter((item) => item.path !== target.path).map((item) => item.path)
        patchConfig({ outputs: list }, 'outputs')
      }, [outputs, patchConfig])

      const addScopeRoot = async (targetScope) => {
        const raw = targetScope === 'study' ? newStudyPath : newWorkPath
        const currentList = targetScope === 'study' ? studyRoots : workRoots
        const area = 'roots-' + targetScope
        const path = raw.trim()
        if (!path) return
        if (currentList.includes(path)) {
          say('warn', '这个目录已添加。', area)
          return
        }
        await patchConfig({ projectRoots: { [targetScope]: [...currentList, path] } }, area, () => {
          restoreRootFocus.current = targetScope
          if (targetScope === 'study') setNewStudyPath(current => current.trim() === path ? '' : current)
          else setNewWorkPath(current => current.trim() === path ? '' : current)
        })
      }

      const removeScopeRoot = async (targetScope, path) => {
        const currentList = targetScope === 'study' ? studyRoots : workRoots
        await patchConfig({ projectRoots: { [targetScope]: currentList.filter(value => value !== path) } }, 'roots-' + targetScope, () => {
          restoreRootFocus.current = targetScope
        })
      }

      const addProjectReportPath = async (rawPath, clearDraft = false) => {
        const path = String(rawPath || '').trim()
        if (!path || annotationOpen || annotationEditing || annotationBusy) return
        const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        if (projectReports.some(item => item.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === normalized)) {
          say('warn', '这个项目目录已开启项目周报。', 'project-reports')
          return
        }
        const previous = requested.current
        if (previous.scope === 'project') {
          requested.current = { ...previous, scope: 'project', period: 'weekly', project: path, key: null }
        }
        const list = [...projectReports.map(item => ({ path: item.path, name: item.storageName ?? item.name })), { path }]
        const ok = await patchConfig({ projectReports: list }, 'project-reports', () => {
          if (clearDraft) {
            restoreProjectReportFocus.current = true
            setNewProjectReportPath(current => current.trim() === path ? '' : current)
          }
        })
        if (!ok) requested.current = previous
      }

      const addProjectReport = async () => addProjectReportPath(newProjectReportPath, true)

      const removeProjectReport = async ({ path }) => {
        if (annotationOpen || annotationEditing || annotationBusy) return
        const list = projectReports.filter(item => item.path !== path).map(item => ({ path: item.path, name: item.storageName ?? item.name }))
        const previous = requested.current
        const removingCurrent = previous.scope === 'project' && previous.project === path
        if (removingCurrent) {
          requested.current = {
            ...previous,
            project: list[0]?.path || '',
            key: null,
          }
        }
        const ok = await patchConfig({ projectReports: list }, 'project-reports', () => {
          if (settingsOpen && settingsTab === 'project-reports') restoreProjectReportFocus.current = true
        })
        if (!ok) requested.current = previous
      }

      const saveReportNames = async () => {
        if (reportNamesBlocked || !reportNameChanges.length) return
        const names = Object.fromEntries(reportNameChanges.map(({ key, value }) => [key, value.trim()]))
        setSavingReportNames(true)
        try {
          const saved = await patchConfig({ reportNames: names }, 'report-names', () => {
            setReportNameDrafts(current => {
              const next = { ...current }
              for (const { key, value } of reportNameChanges) {
                if (next[key] === value) delete next[key]
              }
              return next
            })
          })
          if (saved) say('ok', '已保存，下一次生成日报或周报时生效。', 'report-names')
        } finally {
          if (alive.current) setSavingReportNames(false)
        }
      }

      const meta = (status && status.meta) || null
      const stats = (meta && meta.stats) || null
      const counts = (meta && meta.counts) || null
      const sourceErrors = meta?.sourceErrors || []
      const unreadableCount = meta?.unreadable?.length || 0
      const incomplete = Boolean(sourceErrors.length || unreadableCount)
      const hasReport = Boolean(status && status.hasReport)
      const pendingAnnotations = useMemo(() => annotations.filter(item => item.status !== 'resolved'), [annotations])
      const pendingOverall = useMemo(() => pendingAnnotations.filter(item => item.kind === 'overall').reverse(), [pendingAnnotations])
      const pendingInline = useMemo(() => pendingAnnotations.filter(item => item.kind !== 'overall'), [pendingAnnotations])
      const historyAnnotations = useMemo(() => annotations.filter(item => item.status === 'resolved'), [annotations])
      const annotationAddReady = Boolean(status) && !busy && !annotationOpen && !annotationBusy
      const annotationReviseReady = pendingAnnotations.length > 0 && !busy && !annotationOpen && !annotationEditing && !annotationBusy
      const currentTargetKey = [scope, period, status?.key || key || '', currentProject?.path || ''].join(':')

      const docHighlights = useMemo(() => {
        const list = pendingInline.map(item => ({ id: item.id, quote: item.quote, active: activeAnnotationId === item.id }))
        if (annotationOpen && annotationDraft?.kind === 'inline' && annotationDraft.quote) {
          list.push({ id: '__composer__', quote: annotationDraft.quote, active: true })
        }
        return list
      }, [pendingInline, activeAnnotationId, annotationOpen, annotationDraft])

      const focusAnnotationCard = useCallback((id) => {
        setActiveAnnotationId(id)
        const stage = inlineStageRef.current
        if (!stage) return
        const slot = Array.from(stage.children).find(node => node.getAttribute('data-slot-key') === id)
        if (slot && typeof slot.scrollIntoView === 'function') {
          slot.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        }
      }, [])

      // 纯 DOM 贴边定位：直接写 slot.style.top 与 stage.style.minHeight，绝不调用 setState，避免布局循环。
      const applyInlineAnchorLayout = useCallback(() => {
        const stage = inlineStageRef.current
        const preview = previewRef.current
        if (!stage) return
        if (!preview) {
          stage.style.minHeight = ''
          return
        }
        const slots = new Map()
        for (const child of Array.from(stage.children)) {
          const slotKey = child.getAttribute('data-slot-key')
          if (slotKey) slots.set(slotKey, child)
        }
        const entries = []
        const stageRect = stage.getBoundingClientRect()
        pendingInline.forEach((item, index) => {
          if (!slots.has(item.id)) return
          const block = quoteBlockOf(preview, item.quote)
          const ideal = block ? Math.max(0, Math.round(block.getBoundingClientRect().top - stageRect.top)) : Number.POSITIVE_INFINITY
          entries.push({ key: item.id, ideal, order: index })
        })
        if (annotationOpen && annotationDraft?.kind === 'inline' && slots.has('__composer__')) {
          const block = quoteBlockOf(preview, annotationDraft.quote)
          const ideal = block
            ? Math.max(0, Math.round(block.getBoundingClientRect().top - stageRect.top))
            : Math.max(0, annotationDraft.anchorTop || 0)
          entries.push({ key: '__composer__', ideal, order: pendingInline.length })
        }
        if (!entries.length) {
          stage.style.minHeight = ''
          return
        }
        entries.sort((a, b) => (a.ideal - b.ideal) || (a.order - b.order))
        let cursor = 0
        const newlyPositioned = []
        for (const entry of entries) {
          const node = slots.get(entry.key)
          if (!node) continue
          const height = Math.max(56, Math.ceil(node.offsetHeight || node.getBoundingClientRect().height || 96))
          const top = Number.isFinite(entry.ideal) ? Math.max(entry.ideal, cursor) : cursor
          node.style.top = top + 'px'
          if (node.getAttribute('data-positioned') !== '1') {
            node.setAttribute('data-positioned', '1')
            newlyPositioned.push(node)
          }
          cursor = top + height + 10
        }
        if (newlyPositioned.length && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(() => {
            for (const node of newlyPositioned) {
              if (node.isConnected) node.setAttribute('data-animate', '1')
            }
          })
        }
        const totalHeight = Math.max(0, cursor - 10)
        stage.style.minHeight = totalHeight > 0 ? totalHeight + 'px' : ''
      }, [pendingInline, annotationOpen, annotationDraft])

      layoutFnRef.current = applyInlineAnchorLayout

      const scheduleInlineLayout = useCallback(() => {
        if (layoutRafRef.current) window.cancelAnimationFrame(layoutRafRef.current)
        layoutRafRef.current = window.requestAnimationFrame(() => {
          layoutRafRef.current = 0
          layoutFnRef.current?.()
        })
      }, [])

      // 同步左侧正文块级兜底高亮（针对跨格式/跨行选区未命中行内 <mark> 的情况）与右侧锚定坐标。
      useLayoutEffect(() => {
        const root = previewRef.current
        const container = docRootOf(root)
        if (container) {
          for (const el of Array.from(container.children)) {
            el.removeAttribute('data-annotated')
            el.removeAttribute('data-annotated-active')
            el.removeAttribute('data-annotated-id')
          }
          if (docHighlights.length) {
            const markedIds = new Set(Array.from(container.querySelectorAll('mark[data-note-id]'), el => el.getAttribute('data-note-id')))
            for (const hit of docHighlights) {
              if (markedIds.has(hit.id)) continue
              const block = quoteBlockOf(root, hit.quote)
              if (!block) continue
              block.setAttribute('data-annotated', '1')
              block.setAttribute('data-annotated-id', hit.id)
              if (hit.active) block.setAttribute('data-annotated-active', '1')
            }
          }
        }
        applyInlineAnchorLayout()
      }, [status?.text, docHighlights, annotationEditing, annotationConfirm, annotationNote, annotationRefs, dirPicker, editorExpandedDir, editorDirSelections, refMetaMap, applyInlineAnchorLayout])

      // 必须在 applyInlineAnchorLayout 完成贴边定位后再聚焦与按需微调滚动，避免新卡片仍在 top:0 时把页面拉回顶部。
      useLayoutEffect(() => {
        if (annotationOpen || !scrollRailRef.current) return
        const pending = scrollRailRef.current
        scrollRailRef.current = false
        const kind = typeof pending === 'string' ? pending : pending.kind
        const id = typeof pending === 'object' && pending ? pending.id : ''
        if (kind === 'overall') {
          const cards = railRef.current?.querySelector('.pw-rep-pending-overall')
          cards?.firstElementChild?.scrollIntoView({ block: 'nearest' })
          return
        }
        const stage = inlineStageRef.current
        if (!stage) return
        const slot = (id && Array.from(stage.children).find(node => node.getAttribute('data-slot-key') === id)) || stage.lastElementChild
        if (slot && slot.getAttribute('data-positioned') === '1') {
          slot.scrollIntoView({ block: 'nearest' })
        }
      }, [annotationOpen, annotations])

      useLayoutEffect(() => {
        if (!annotationOpen) return
        const node = composerRef.current
        const input = node?.querySelector('textarea')
        if (input) {
          autoSizeTextarea(input)
          input.focus({ preventScroll: true })
        }
        const slot = node?.closest?.('.pw-rep-anchored-slot')
        if (!slot || slot.getAttribute('data-positioned') === '1') {
          node?.scrollIntoView({ block: 'nearest' })
        }
      }, [annotationOpen])

      useEffect(() => {
        if (typeof ResizeObserver !== 'function') return undefined
        const preview = previewRef.current
        if (!preview) return undefined
        const observer = new ResizeObserver(() => scheduleInlineLayout())
        observer.observe(preview)
        return () => {
          observer.disconnect()
          if (layoutRafRef.current) {
            window.cancelAnimationFrame(layoutRafRef.current)
            layoutRafRef.current = 0
          }
        }
      }, [hasReport, scheduleInlineLayout])

      const renderPathEditor = ({ mode, paths, input, onInputChange, onAddPaths, onRemovePath, disabled }) => {
        const expandedKey = editorExpandedDir && editorExpandedDir.mode === mode ? editorExpandedDir.refKey : null
        const expandedMeta = expandedKey ? refMetaMap[expandedKey] : null
        const commitLines = (lines) => {
          if (!lines.length) return
          onAddPaths(lines)
          inspectEditorRefs(lines, mode, true)
        }
        const commitInputIfPath = (rawText) => {
          const lines = parseRefPathLines(rawText)
          if (!lines.length) return false
          if (lines.length === 1 && !/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(lines[0])) return false
          commitLines(lines)
          onInputChange('')
          return true
        }
        return h('div', {
          style: S.refEditorBox,
          onDragOver: (event) => {
            if (disabled) return
            event.preventDefault()
          },
          onDrop: (event) => {
            if (disabled) return
            const lines = extractTransferPaths(event.dataTransfer)
            if (!lines.length) return
            event.preventDefault()
            commitLines(lines)
            onInputChange('')
          },
        },
          paths.length
            ? h('div', { style: S.refEditorList },
                paths.map((path) => {
                  const meta = refMetaMap[path]
                  const invalid = meta && (meta.readable === false || meta.kind === 'missing')
                  const isDir = Boolean(meta && meta.kind === 'dir' && meta.readable && Array.isArray(meta.files) && meta.files.length > 0)
                  const isOpen = Boolean(isDir && expandedKey && (expandedKey === path || (expandedMeta && expandedMeta.path === meta.path)))
                  const kindLabel = invalid ? '!' : isDir ? '目录' : meta ? '文档' : ''
                  const selectionKey = isDir ? (Object.hasOwn(editorDirSelections, path) ? path : Object.hasOwn(editorDirSelections, meta.path) ? meta.path : path) : path
                  const chosen = isDir ? (editorDirSelections[selectionKey] || null) : null
                  const metaTail = invalid && meta.reason
                    ? ' · ' + meta.reason
                    : isDir && meta.count
                      ? (chosen && chosen.length !== meta.files.length ? ' · ' + chosen.length + '/' + meta.files.length + ' 份' : ' · ' + meta.count + ' 份')
                      : ''
                  const selectedList = isOpen ? (chosen || meta.files.map(f => f.path)) : []
                  return h('div', { key: path, style: S.refEditorItem },
                    h('span', {
                      style: invalid ? S.refChipWarn : isOpen ? S.refChipActive : S.refChip,
                      title: path + (invalid && meta.reason ? '（' + meta.reason + '）' : ''),
                    },
                      kindLabel ? h('span', { style: invalid ? S.refChipKindWarn : S.refChipKind }, kindLabel) : null,
                      isDir
                        ? h('button', {
                            type: 'button',
                            style: S.refChipDirTrigger,
                            disabled,
                            title: '点击展开或收起目录文档列表',
                            onClick: () => {
                              if (isOpen) {
                                setEditorExpandedDir(null)
                              } else {
                                setEditorDirSelections(current => (
                                  Object.hasOwn(current, selectionKey) ? current : { ...current, [selectionKey]: meta.files.map(f => f.path) }
                                ))
                                setEditorExpandedDir({ mode, refKey: path })
                              }
                            },
                          },
                            h('span', { style: S.refChipName }, meta.name || baseNameOf(path)),
                            metaTail ? h('span', { style: S.refChipMeta }, metaTail) : null,
                            h('span', { style: S.refChipCaret, 'aria-hidden': true }, isOpen ? '▴' : '▾'),
                          )
                        : [
                            h('span', { key: 'name', style: S.refChipName }, (meta && meta.name) || baseNameOf(path)),
                            metaTail ? h('span', { key: 'meta', style: S.refChipMeta }, metaTail) : null,
                          ],
                      h('button', {
                        type: 'button',
                        style: S.refChipRemove,
                        'aria-label': '移除 ' + baseNameOf(path),
                        disabled,
                        onClick: () => {
                          if (isOpen) setEditorExpandedDir(null)
                          setEditorDirSelections(current => {
                            if (!Object.hasOwn(current, path) && !(meta && Object.hasOwn(current, meta.path))) return current
                            const next = { ...current }
                            delete next[path]
                            if (meta) delete next[meta.path]
                            return next
                          })
                          onRemovePath(path)
                        },
                      }, '×'),
                    ),
                    isOpen
                      ? h('div', { style: S.dirPickerInline, className: 'pw-rep-dir-picker' },
                          h('div', { style: S.dirPickerList },
                            meta.files.map(file => {
                              const checked = selectedList.includes(file.path)
                              return h('label', {
                                key: file.path,
                                className: 'pw-rep-dir-row',
                                style: S.dirPickerRow,
                                title: file.path,
                              },
                                h('input', {
                                  type: 'checkbox',
                                  checked,
                                  style: S.dirPickerCheck,
                                  onChange: () => {
                                    setEditorDirSelections(current => {
                                      const prev = current[selectionKey] || meta.files.map(f => f.path)
                                      const next = prev.includes(file.path)
                                        ? prev.filter(p => p !== file.path)
                                        : [...prev, file.path]
                                      return { ...current, [selectionKey]: next }
                                    })
                                  },
                                }),
                                h('span', { style: S.dirPickerName }, file.name),
                              )
                            }),
                          ),
                        )
                      : null,
                  )
                }),
              )
            : null,
          h('input', {
            type: 'text',
            style: S.refPathInput,
            value: input,
            disabled,
            spellCheck: false,
            'aria-label': '文档路径',
            placeholder: '文档路径',
            onChange: (event) => onInputChange(event.target.value),
            onBlur: (event) => {
              if (!disabled) commitInputIfPath(event.target.value)
            },
            onPaste: (event) => {
              const lines = extractTransferPaths(event.clipboardData)
              if (!lines.length) return
              const rawText = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || ''
              if (/[\r\n]/.test(rawText) || lines.some(line => /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(line))) {
                event.preventDefault()
                commitLines(lines)
                onInputChange('')
              }
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                const lines = parseRefPathLines(input)
                if (!lines.length) return
                event.preventDefault()
                commitLines(lines)
                onInputChange('')
              }
            },
          }),
        )
      }

      const renderRefChips = (item, refs, disabled) => {
        if (!Array.isArray(refs) || !refs.length) return null
        const activePicker = dirPicker && dirPicker.itemId === item.id
          ? refs.find(ref => ref.path === dirPicker.refPath && ref.kind === 'dir' && ref.readable && Array.isArray(ref.files) && ref.files.length)
          : null
        return h('div', { key: 'refs', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2, minWidth: 0, maxWidth: '100%' } },
          h('div', { style: S.refChipWrap },
            refs.map((ref, idx) => {
              const invalid = ref.readable === false || ref.kind === 'missing'
              const pickable = !invalid && ref.kind === 'dir' && Array.isArray(ref.files) && ref.files.length > 0 && !disabled
              const icon = invalid ? '!' : ref.kind === 'dir' ? '目录' : '文档'
              const countText = !invalid && ref.kind === 'dir' && ref.count ? ' · ' + ref.count + ' 份' : ''
              const tail = invalid && ref.reason ? ' · ' + ref.reason : countText
              const isOpen = Boolean(activePicker && activePicker.path === ref.path)
              if (pickable) {
                return h('button', {
                  key: (ref.path || ref.raw || '') + '-' + idx,
                  type: 'button',
                  className: 'pw-rep-ref-btn',
                  style: isOpen ? S.refChipActive : S.refChipBtn,
                  'aria-expanded': isOpen,
                  title: '点击筛选该目录中的文档：' + ref.path,
                  onClick: () => {
                    if (isOpen) {
                      setDirPicker(null)
                    } else {
                      setDirPicker({ itemId: item.id, refPath: ref.path, selected: ref.files.map(f => f.path) })
                    }
                  },
                },
                  h('span', { style: S.refChipKind }, icon),
                  h('span', { style: S.refChipName }, ref.name || ref.raw),
                  tail ? h('span', { style: S.refChipMeta }, tail) : null,
                  h('span', { style: S.refChipCaret, 'aria-hidden': true }, isOpen ? '▴' : '▾'),
                )
              }
              return h('span', {
                key: (ref.path || ref.raw || '') + '-' + idx,
                style: invalid ? S.refChipWarn : S.refChip,
                title: ref.path + (ref.reason ? '（' + ref.reason + '）' : ''),
              },
                h('span', { style: invalid ? S.refChipKindWarn : S.refChipKind }, icon),
                h('span', { style: S.refChipName }, ref.name || ref.raw),
                tail ? h('span', { style: S.refChipMeta }, tail) : null,
              )
            }),
          ),
          activePicker
            ? h('div', { style: S.dirPickerBox, className: 'pw-rep-dir-picker' },
                h('div', { style: S.dirPickerList },
                  activePicker.files.map(file => {
                    const checked = dirPicker.selected.includes(file.path)
                    return h('label', {
                      key: file.path,
                      className: 'pw-rep-dir-row',
                      style: S.dirPickerRow,
                      title: file.path,
                    },
                      h('input', {
                        type: 'checkbox',
                        checked,
                        style: S.dirPickerCheck,
                        onChange: () => {
                          setDirPicker(current => {
                            if (!current) return current
                            const next = current.selected.includes(file.path)
                              ? current.selected.filter(p => p !== file.path)
                              : [...current.selected, file.path]
                            return { ...current, selected: next }
                          })
                        },
                      }),
                      h('span', { style: S.dirPickerName }, file.name),
                    )
                  }),
                ),
                h('div', { style: S.dirPickerFooter },
                  h('span', { style: S.annotationHint }, '已选 ' + dirPicker.selected.length + ' / ' + activePicker.files.length),
                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 10 } },
                    h('button', {
                      type: 'button',
                      className: 'pw-rep-soft-btn',
                      style: S.annotationTextAction,
                      disabled: annotationBusy,
                      onClick: () => setDirPicker(null),
                    }, '取消'),
                    h('button', {
                      type: 'button',
                      className: 'pw-rep-outline-btn',
                      style: S.annotationSave,
                      disabled: annotationBusy || dirPicker.selected.length === 0,
                      onClick: () => applyDirPicker(item, activePicker, dirPicker.selected),
                    }, annotationBusy ? '保存中…' : '确定'),
                  ),
                ),
              )
            : null,
        )
      }

      const renderAnnotation = (item) => {
        const editing = annotationEditing && annotationEditing.id === item.id
        const confirming = annotationConfirm === item.id
        const active = activeAnnotationId === item.id
        const operationDisabled = Boolean(busy || annotationBusy)
        const button = (label, action, style, extra = {}) => {
          const unavailable = extra.disabled ?? operationDisabled
          return h('button', {
            type: 'button',
            style,
            disabled: unavailable || loading,
            'data-keep-tone': navigating && !unavailable ? '1' : undefined,
            onClick: action,
            ...extra,
          }, label)
        }
        return h('div', {
          key: item.id,
          style: S.annotationItem,
          className: 'pw-rep-note',
          'data-active': active ? '1' : '0',
          'data-editing': editing || confirming ? '1' : '0',
          onMouseEnter: () => setActiveAnnotationId(item.id),
          onMouseLeave: () => setActiveAnnotationId(current => current === item.id ? null : current),
        },
          item.kind === 'overall'
            ? h('div', { style: S.annotationMeta },
                h('span', { style: S.annotationKindTag }, '整篇'),
                item.status === 'resolved' ? h('span', { style: { ...S.annotationTag, marginLeft: 'auto' } }, '已应用') : null,
              )
            : h('div', { style: S.annotationQuoteRow },
                h('button', {
                  type: 'button',
                  style: S.annotationQuote,
                  title: '定位到正文',
                  onClick: () => { setActiveAnnotationId(item.id); flashQuote(item.quote) },
                }, item.quote),
                item.status === 'resolved' ? h('span', { style: S.annotationTag }, '已应用') : null,
              ),
          editing ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            h('textarea', {
              ref: autoSizeTextarea,
              style: S.annotationInput, rows: 2, value: annotationEditing.note,
              'aria-label': '修改批注', maxLength: ANNOTATION_NOTE_LIMIT, autoFocus: true,
              onChange: event => {
                autoSizeTextarea(event.target)
                setEditError(null)
                setAnnotationEditing(current => current ? { ...current, note: event.target.value } : current)
              },
              onKeyDown: event => noteKeyDown(event, Boolean(annotationEditing.note.trim()), saveAnnotationEdit, cancelEdit),
            }),
            renderPathEditor({
              mode: 'edit',
              paths: annotationEditing.refPaths || [],
              input: annotationEditing.refInput || '',
              disabled: operationDisabled || loading,
              onInputChange: value => setAnnotationEditing(current => current ? { ...current, refInput: value } : current),
              onAddPaths: lines => setAnnotationEditing(current => current ? { ...current, refPaths: mergeRefPaths(current.refPaths, lines) } : current),
              onRemovePath: path => setAnnotationEditing(current => current ? { ...current, refPaths: (current.refPaths || []).filter(p => p !== path) } : current),
            }),
            editError ? h('div', { role: 'alert', style: S.annotationError }, editError) : null,
          ) : [
            item.note ? h('div', { key: 'note', style: S.annotationNote }, item.note) : null,
            renderRefChips(item, item.refs, operationDisabled || loading),
          ],
          h('div', { style: S.annotationFooter },
            h('span', { style: S.annotationHint }, stampOf(item.createdAt)),
            h('div', { className: 'pw-rep-note-actions' },
              editing ? [
                button('取消', cancelEdit, S.annotationTextAction, { key: 'cancel', className: 'pw-rep-soft-btn' }),
                button(annotationBusy ? '保存中…' : '保存修改', saveAnnotationEdit, S.annotationSave, { key: 'save', className: 'pw-rep-outline-btn', disabled: operationDisabled || !annotationEditing.note.trim() }),
              ] : confirming ? [
                button('取消', () => setAnnotationConfirm(null), S.annotationTextAction, { key: 'cancel', className: 'pw-rep-soft-btn' }),
                button('确认删除', () => removeAnnotation(item), S.annotationDelete, { key: 'delete', className: 'pw-rep-danger-btn' }),
              ] : [
                button('编辑', () => {
                  const initPaths = Array.isArray(item.refPaths) ? [...item.refPaths] : []
                  setEditError(null)
                  setDirPicker(null)
                  setEditorExpandedDir(null)
                  setEditorDirSelections({})
                  setAnnotationEditing({ id: item.id, note: item.note, refPaths: initPaths, refInput: '' })
                  setAnnotationConfirm(null)
                  if (Array.isArray(item.refs) && item.refs.length) {
                    setRefMetaMap(current => {
                      const next = { ...current }
                      for (const ref of item.refs) {
                        if (ref.raw) next[ref.raw] = ref
                        if (ref.path) next[ref.path] = ref
                      }
                      return next
                    })
                  } else if (initPaths.length) {
                    inspectEditorRefs(initPaths, 'edit', false)
                  }
                }, S.annotationTextAction, { key: 'edit', className: 'pw-rep-soft-btn' }),
                item.status === 'resolved' ? button('重新处理', () => reopenAnnotation(item), S.annotationTextAction, { key: 'reopen', className: 'pw-rep-soft-btn' }) : null,
                button('删除', () => removeAnnotation(item), { ...S.annotationTextAction, color: C.dim }, { key: 'delete', className: 'pw-rep-soft-btn pw-rep-soft-btn-danger' }),
              ],
            ),
          ),
        )
      }

      const composer = annotationOpen && annotationDraft
        ? h('div', { style: S.annotationComposer, className: 'pw-rep-composer', ref: composerRef },
            annotationDraft.kind === 'inline'
              ? h('div', { style: S.annotationComposerQuote }, annotationDraft.quote)
              : h('div', { style: S.annotationMeta }, h('span', { style: S.annotationKindTag }, '整篇')),
            h('textarea', {
              style: S.annotationInput,
              rows: 2,
              value: annotationNote,
              'aria-label': annotationDraft.kind === 'overall' ? '整篇批注内容' : '批注内容',
              placeholder: '修改意见',
              maxLength: ANNOTATION_NOTE_LIMIT,
              onChange: (event) => {
                autoSizeTextarea(event.target)
                setAnnotationError(null)
                setAnnotationNote(event.target.value)
              },
              onKeyDown: (event) => noteKeyDown(event, Boolean(annotationNote.trim()), saveAnnotation, cancelAnnotation),
            }),
            renderPathEditor({
              mode: 'create',
              paths: annotationRefs,
              input: annotationRefInput,
              disabled: loading || annotationBusy,
              onInputChange: setAnnotationRefInput,
              onAddPaths: lines => setAnnotationRefs(current => mergeRefPaths(current, lines)),
              onRemovePath: path => setAnnotationRefs(current => current.filter(p => p !== path)),
            }),
            annotationError ? h('div', { role: 'alert', style: S.annotationError }, annotationError) : null,
            h('div', { style: S.annotationActions },
              h('button', { type: 'button', className: 'pw-rep-soft-btn', style: S.annotationTextAction, onClick: cancelAnnotation }, '取消'),
              h('button', { type: 'button', style: S.annotationSave, className: 'pw-rep-outline-btn pw-rep-note-save', disabled: loading || annotationBusy || !annotationNote.trim(), onClick: saveAnnotation }, annotationBusy ? '保存中…' : '保存'),
            ),
          )
        : null

      const periodLabel = (PERIODS.find((item) => item.key === period) || PERIODS[0]).label
      const short = (status && status.shortLabel) || { text: periodLabel, weekday: null }
      const rangeText = short.text

      const recordTitle = scope === 'project'
        ? '项目周报' + (currentProject ? ' · ' + currentProject.name : '')
        : scopeLabel + periodLabel

      const recordStats = hasReport ? (scope === 'project' ? [
        meta?.dailies ? { label: '项目记录', value: meta.dailies.used.length + ' 天' } : null,
        meta?.dailies?.absent?.length ? { label: '无该项目', value: meta.dailies.absent.length + ' 天' } : null,
        meta?.dailies?.missing?.length ? { label: '缺日报', value: meta.dailies.missing.length + ' 天', tone: 'warn' } : null,
        meta?.durationMs != null ? { label: '耗时', value: elapsed(meta.durationMs) } : null,
      ] : [
        period !== 'daily' && meta?.dailies ? { label: '日报', value: meta.dailies.used.length + ' 天' } : null,
        stats ? { label: period === 'daily' ? '会话' : '会话累计', value: stats.sessions || 0 } : null,
        stats?.errors ? { label: '报错', value: stats.errors, tone: 'err' } : null,
        ...['dsh', 'codex', 'claude', 'alma', 'opencode', 'antigravity', 'workbuddy']
          .filter(name => counts?.[name])
          .map(name => ({ label: SOURCE_LABEL[name], value: counts[name] })),
        meta?.durationMs != null ? { label: '耗时', value: elapsed(meta.durationMs) } : null,
      ]).filter(Boolean) : []

      const summaryStats = recordStats.slice(0, 2)

      const renderScheduleRow = ({ rowKey, label, sublabel, target, task, nextRunAt }) => {
        const value = scheduleValueOf(rowKey, task.cron)
        return h('div', { key: rowKey, style: S.schedRow, className: 'pw-rep-sched-row' },
          h('div', { style: S.schedInfo },
            h('div', { style: S.schedLabel, title: sublabel || label }, label),
            h('div', { style: S.schedMeta },
              task.enabled && nextRunAt
                ? '下次：' + when(nextRunAt)
                : task.enabled ? '已开启' : '未开启',
            ),
          ),
          h('div', { style: S.schedControls },
            h('input', {
              type: 'text',
              style: S.schedCron,
              value,
              placeholder: DEFAULT_CRONS[target.period] || DEFAULT_CRONS.weekly,
              spellCheck: false,
              disabled: blocked,
              'aria-label': label + ' cron 表达式',
              onChange: (event) => setCronDrafts(current => ({ ...current, [rowKey]: event.target.value })),
              onBlur: (event) => {
                if (event.relatedTarget?.getAttribute('role') !== 'switch') commitTaskCron(rowKey, target, task)
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              },
            }),
            h(Switch, {
              checked: task.enabled,
              disabled: blocked,
              label: label + '定时任务',
              onChange: () => toggleTaskSchedule(rowKey, target, task),
            }),
          ),
        )
      }

      const renderGroupedPaths = ({ rows, empty, value, onChange, onAdd, placeholder, ariaLabel, inputBusy, extraAction, area, containerRef, className }) => {
        const addDisabled = inputBusy || !value.trim()
        return h('div', { ref: containerRef, className },
          h('div', { style: S.groupCard },
            rows.length
              ? rows.map((row, index) => h('div', {
                  key: row.key || row.path,
                  className: 'pw-rep-group-row',
                  style: { ...S.groupRow, borderTop: index === 0 ? 'none' : '1px solid ' + C.border },
                },
                  h('div', { style: S.groupRowMain },
                    h('span', { style: S.groupPathText }, row.path),
                    row.inactive ? h('span', { style: S.statusDim }, '未启用')
                      : row.readable === false ? h('span', { style: S.statusWarn }, '无法访问')
                        : row.badge ? h('span', { style: S.statusDim }, row.badge) : null,
                  ),
                  row.onRemove
                    ? h('button', {
                        type: 'button',
                        className: 'pw-rep-row-remove',
                        style: S.rowRemoveBtn,
                        'aria-label': '移除 ' + (row.removeLabel || row.path),
                        disabled: blocked,
                        onClick: row.onRemove,
                      }, '移除')
                    : null,
                ))
              : h('div', { style: S.groupEmpty }, empty),
            h('div', { style: { ...S.groupAddRow, borderTop: '1px solid ' + C.border } },
              h('input', {
                style: S.groupAddInput,
                value,
                placeholder,
                'aria-label': ariaLabel || placeholder,
                spellCheck: false,
                disabled: inputBusy,
                onChange: event => onChange(event.target.value),
                onKeyDown: event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !addDisabled) onAdd()
                },
              }),
              h('button', {
                type: 'button',
                className: 'pw-rep-ghost',
                style: { height: 30, padding: '0 12px', fontSize: 12 },
                disabled: addDisabled,
                onClick: onAdd,
              }, '添加'),
            ),
          ),
          extraAction || null,
          note?.area === area ? h('div', { style: { marginTop: 8 } }, h(Notice, { note })) : null,
        )
      }

      const drawerScopesContent = h('div', { style: S.drawerStack },
        h('div', { style: S.drawerBlock },
          h('div', { style: S.drawerBlockTitle }, '工作目录'),
          renderGroupedPaths({
            containerRef: workRootsRef,
            className: 'pw-rep-work-roots',
            rows: workRoots.map(path => ({
              path,
              readable: !config.unreadableProjectPaths?.includes(path),
              onRemove: () => removeScopeRoot('work', path),
            })),
            empty: !status ? '读取中…' : hasLegacyWork ? '沿用已有项目配置' : '暂无目录',
            value: newWorkPath,
            onChange: setNewWorkPath,
            onAdd: () => addScopeRoot('work'),
            placeholder: '添加目录路径',
            ariaLabel: '工作目录路径',
            inputBusy: blocked || !status,
            area: 'roots-work',
          }),
        ),

        h('div', { style: S.drawerBlockDivider },
          h('div', { style: S.drawerBlockTitle }, '学习目录'),
          renderGroupedPaths({
            containerRef: studyRootsRef,
            className: 'pw-rep-study-roots',
            rows: studyRoots.map(path => ({
              path,
              readable: !config.unreadableProjectPaths?.includes(path),
              onRemove: () => removeScopeRoot('study', path),
            })),
            empty: !status ? '读取中…' : hasLegacyStudy ? '沿用已有项目配置' : '暂无目录',
            value: newStudyPath,
            onChange: setNewStudyPath,
            onAdd: () => addScopeRoot('study'),
            placeholder: '添加目录路径',
            ariaLabel: '学习目录路径',
            inputBusy: blocked || !status,
            area: 'roots-study',
          }),
        ),
      )

      const projectReportBusy = blocked || annotationOpen || annotationEditing || annotationBusy
      const drawerProjectReportsContent = h('div', { style: S.drawerStack },
        h('div', { style: S.drawerBlock },
          h('div', { style: S.drawerBlockTitle }, '项目周报'),
          h('div', { style: S.groupCard, ref: projectReportAddRef },
            projectReports.length
              ? projectReports.map((item, index) => h('div', {
                  key: item.path,
                  className: 'pw-rep-group-row',
                  style: { ...S.groupRow, alignItems: 'center', borderTop: index === 0 ? 'none' : '1px solid ' + C.border },
                },
                  h('div', { style: { minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 3 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, item.name),
                      item.name !== item.sourceName
                        ? h('span', { style: { fontSize: 12, color: C.dim } }, item.sourceName)
                        : null,
                      h('span', { style: item.hasReport ? S.statusOk : S.statusDim }, item.hasReport ? '已生成' : '未生成'),
                      item.readable === false ? h('span', { style: S.statusWarn }, '无法访问') : null,
                    ),
                    h('span', { style: S.groupSubPath }, item.path),
                  ),
                  h('button', {
                    type: 'button',
                    className: 'pw-rep-row-remove',
                    style: S.rowRemoveBtn,
                    'aria-label': '移除 ' + item.name,
                    disabled: projectReportBusy,
                    onClick: () => removeProjectReport(item),
                  }, '移除'),
                ))
              : h('div', { style: S.groupEmpty }, '暂无项目'),
            h('div', { style: { ...S.groupAddRow, borderTop: '1px solid ' + C.border } },
              h('input', {
                style: S.groupAddInput,
                value: newProjectReportPath,
                placeholder: '添加项目目录路径',
                'aria-label': '项目周报目录路径',
                spellCheck: false,
                disabled: projectReportBusy || !status,
                onChange: event => setNewProjectReportPath(event.target.value),
                onKeyDown: event => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !projectReportBusy && newProjectReportPath.trim()) addProjectReport()
                },
              }),
              h('button', {
                type: 'button',
                className: 'pw-rep-ghost',
                style: { height: 30, padding: '0 12px', fontSize: 12 },
                disabled: projectReportBusy || !status || !newProjectReportPath.trim(),
                onClick: addProjectReport,
              }, '添加'),
            ),
          ),
          note?.area === 'project-reports' ? h('div', { style: { marginTop: 8 } }, h(Notice, { note })) : null,
        ),

        workReportCandidates.length
          ? h('div', { style: S.drawerBlockDivider },
              h('div', { style: S.drawerBlockTitle }, '快速添加'),
              h('div', { style: S.candidateWrap },
                workReportCandidates.map(item => h('button', {
                  key: item.key,
                  type: 'button',
                  className: 'pw-rep-candidate-chip',
                  style: S.candidateChip,
                  title: item.path,
                  disabled: projectReportBusy,
                  onClick: () => addProjectReportPath(item.path, false),
                },
                  h('span', { style: { color: C.dim }, 'aria-hidden': true }, '＋'),
                  h('span', null, item.name),
                  item.name !== item.sourceName ? h('span', { style: { fontSize: 11, color: C.dim } }, '(' + item.sourceName + ')') : null,
                )),
              ),
            )
          : null,
      )

      const renderNameGroup = (title, rows, first) => h('div', { key: title, style: first ? S.drawerBlock : S.drawerBlockDivider },
        h('div', { style: S.drawerBlockTitle }, title),
        rows.length
          ? h('div', { style: S.groupCard },
              h('div', { style: S.nameTableHead, 'aria-hidden': true },
                h('span', null, '目录名'),
                h('span', null, '报告名称'),
              ),
              rows.map((row, index) => h('label', {
                key: row.key,
                className: 'pw-rep-name-row pw-rep-group-row',
                style: { ...S.nameTableRow, borderTop: index === 0 ? 'none' : '1px solid ' + C.border },
              },
                h('span', { style: { fontSize: 13, fontWeight: 550, color: C.text, overflowWrap: 'anywhere', minWidth: 0 } }, row.sourceName),
                h('input', {
                  style: S.nameTableInput,
                  value: row.value,
                  placeholder: row.sourceName,
                  'aria-label': row.sourceName + '的报告名称',
                  maxLength: 80,
                  disabled: reportNamesBlocked,
                  onChange: event => {
                    const nextVal = event.target.value
                    setReportNameDrafts(current => ({ ...current, [row.key]: nextVal }))
                  },
                }),
              )),
            )
          : h('div', { style: S.drawerEmpty }, '暂无项目'),
      )

      const drawerNamesContent = h('div', { style: S.drawerStack },
        !status
          ? h('div', { style: S.drawerEmpty }, '读取中…')
          : namingRows.length
            ? [
                renderNameGroup('工作', workNamingRows, true),
                renderNameGroup('学习', studyNamingRows, false),
              ]
            : h('div', { style: S.drawerEmpty }, '暂无已识别项目'),
        reportNameChanges.length
          ? h('div', { style: S.saveBar },
              h('span', { style: { fontSize: 12, color: C.dim } }, reportNameChanges.length + ' 项未保存'),
              h('div', { style: { display: 'flex', gap: 8 } },
                h('button', {
                  type: 'button',
                  className: 'pw-rep-ghost',
                  disabled: reportNamesBlocked,
                  onClick: () => setReportNameDrafts({}),
                }, '重置'),
                h('button', {
                  type: 'button',
                  style: { ...S.primary, height: 32, minWidth: 76, padding: '0 14px', fontSize: 12 },
                  disabled: reportNamesBlocked,
                  onClick: saveReportNames,
                }, savingReportNames ? '保存中…' : '保存'),
              ),
            )
          : null,
        note?.area === 'report-names' ? h(Notice, { note }) : null,
      )

      const scheduleNextRuns = config.scheduleNextRuns || {}
      const drawerSchedulesContent = h('div', { style: S.drawerStack },
        note?.area === 'schedule' ? h(Notice, { note }) : null,
        ['work', 'study'].map((targetScope, groupIdx) => {
          const groupTitle = targetScope === 'work' ? '工作报告' : '学习报告'
          return h('div', { key: targetScope, style: groupIdx === 0 ? S.drawerBlock : S.drawerBlockDivider },
            h('div', { style: S.drawerBlockTitle }, groupTitle),
            h('div', { style: S.groupCard },
              PERIODS.map((p, index) => {
                const task = config.schedules?.[targetScope]?.[p.key] || { enabled: false, cron: DEFAULT_CRONS[p.key] }
                const rowKey = targetScope + ':' + p.key
                const nextRunAt = Object.hasOwn(scheduleNextRuns, rowKey)
                  ? scheduleNextRuns[rowKey]
                  : (scope === targetScope && period === p.key ? config.schedule?.nextRunAt : null)
                return h('div', { key: rowKey, style: { borderTop: index === 0 ? 'none' : '1px solid ' + C.border } },
                  renderScheduleRow({
                    rowKey,
                    label: (targetScope === 'work' ? '工作' : '学习') + p.label,
                    target: { scope: targetScope, period: p.key },
                    task,
                    nextRunAt,
                  }),
                )
              }),
            ),
          )
        }),
        h('div', { style: S.drawerBlockDivider },
          h('div', { style: S.drawerBlockTitle }, '项目周报'),
          projectReports.length
            ? h('div', { style: S.groupCard }, projectReports.map((item, index) => {
                const task = item.schedule || config.projectSchedules?.[item.id] || { enabled: false, cron: DEFAULT_CRONS.weekly }
                const rowKey = 'project:' + item.path
                const nextRunAt = item.schedule?.nextRunAt ?? (scope === 'project' && currentProject?.path === item.path ? config.schedule?.nextRunAt : null)
                return h('div', { key: rowKey, style: { borderTop: index === 0 ? 'none' : '1px solid ' + C.border } },
                  renderScheduleRow({
                    rowKey,
                    label: item.name,
                    sublabel: item.path,
                    target: { scope: 'project', period: 'weekly', project: item.path },
                    task,
                    nextRunAt,
                  }),
                )
              }))
            : h('div', { style: S.drawerEmpty }, '暂无项目周报'),
        ),
      )

      const drawerIOContent = h('div', { style: S.drawerStack },
        h('div', { style: S.drawerBlock },
          h('div', { style: S.drawerBlockTitle }, '会话来源'),
          renderGroupedPaths({
            rows: sources.map((item) => ({
              key: item.id,
              path: item.builtin ? 'dsh 会话记录' : item.path,
              readable: item.readable,
              inactive: item.enabled === false,
              onRemove: () => removeSource(item),
            })),
            empty: '暂无来源',
            value: newSource,
            onChange: setNewSource,
            onAdd: addSource,
            placeholder: '添加来源路径',
            ariaLabel: '会话来源路径',
            inputBusy: blocked,
            area: 'sources',
            extraAction: sources.some((item) => item.kind === 'dsh')
              ? null
              : h('div', { style: { marginTop: 8 } },
                  h('button', { type: 'button', className: 'pw-rep-link', disabled: blocked, onClick: addDshSource }, '添加 dsh 会话来源'),
                ),
          }),
        ),

        h('div', { style: S.drawerBlockDivider },
          h('div', { style: S.drawerBlockTitle }, '保存根目录'),
          renderGroupedPaths({
            rows: outputs.map((item, idx) => ({
              key: item.path,
              path: item.path,
              readable: item.readable,
              badge: idx === 0 && outputs.length > 1 ? '主库' : undefined,
              onRemove: () => removeOutput(item),
            })),
            empty: '暂无保存目录',
            value: newOutput,
            onChange: setNewOutput,
            onAdd: addOutput,
            placeholder: '添加保存目录路径',
            ariaLabel: '保存根目录路径',
            inputBusy: blocked,
            area: 'outputs',
          }),
        ),
      )

      return h(
        'div',
        { style: S.root, className: 'pw-panel pw-rep', 'data-preserve-controls': preservingControls ? '1' : undefined },
        h('style', null, BASE_CSS + [
              '.pw-rep-scope{border:0;background:transparent;color:' + C.dim + ';padding:0 18px;height:28px;border-radius:7px;font:inherit;font-size:13px;cursor:pointer}',
              '.pw-rep-scope[data-on="1"]{background:' + C.base + ';color:' + C.text + ';font-weight:550;box-shadow:0 1px 3px rgba(0,0,0,.09)}',
              '.pw-rep-scope:hover{color:' + C.text + '}',
              '.pw-rep-tab{border:none;background:transparent;color:' + C.dim + ';border-radius:6px;padding:0 10px;height:28px;font-size:12px;cursor:pointer;font-family:inherit;transition:background 120ms ease,color 120ms ease}',
              '.pw-rep-tab:hover{color:' + C.text + '}',
              '.pw-rep-tab[data-on="1"]{background:' + C.base + ';color:' + C.text + ';font-weight:550;box-shadow:0 1px 2px rgba(0,0,0,0.08)}',
              '.pw-rep-project-tab{display:inline-flex;align-items:center;gap:6px;max-width:200px;overflow:hidden;white-space:nowrap}',
              '.pw-rep-project-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto}',
              '.pw-rep-project-select{height:34px;border:1px solid ' + C.border + ';background:' + C.base + ';color:' + C.text + ';border-radius:8px;padding:0 28px 0 10px;font-size:13px;font-family:inherit;cursor:pointer;max-width:240px}',
              '.pw-rep-header-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:38px;padding:0 14px;border:1px solid ' + C.borderStrong + ';background:' + C.base + ';color:' + C.text + ';border-radius:9px;font-size:13px;cursor:pointer;font-family:inherit;white-space:nowrap}',
              '.pw-rep-header-btn:hover:not(:disabled){background:' + C.layer1 + '}',
              '.pw-rep-header-settings{border-color:' + C.border + ';background:transparent;color:' + C.dim + '}',
              '.pw-rep-header-settings:hover:not(:disabled){background:' + C.base + ';color:' + C.text + ';border-color:' + C.borderStrong + '}',
              '.pw-rep-link{border:none;background:transparent;color:' + C.brand + ';font-size:13px;cursor:pointer;padding:0;font-family:inherit;line-height:22px;display:inline-flex;align-items:center;min-height:24px}',
              '.pw-rep-link:hover{text-decoration:underline;text-underline-offset:3px}',
              '.pw-rep-link[disabled]{color:' + C.faint + ';cursor:default}',
              '.pw-rep-link[disabled]:hover{color:' + C.faint + '}',
              '.pw-rep-nav{border:none;background:transparent;color:' + C.dim + ';width:28px;height:34px;line-height:1;font-size:14px;cursor:pointer;padding:0;border-radius:6px;font-family:inherit;display:inline-flex;align-items:center;justify-content:center}',
              '.pw-rep-nav:hover:not(:disabled){background:' + C.layer2 + ';color:' + C.text + '}',
              '.pw-rep-nav[disabled]{color:' + C.dim + ';opacity:.45;cursor:default;background:transparent}',
              '.pw-rep-body{display:grid;grid-template-columns:minmax(0,1fr) 312px;gap:24px;align-items:start;min-width:0;margin-top:14px;padding-top:18px;border-top:1px solid ' + C.border + '}',
              '.pw-rep-preview-wrap{position:relative;min-width:0}',
              '.pw-panel .pw-rep-preview:focus,.pw-panel .pw-rep-preview:focus-visible,.pw-panel .pw-rep-rail:focus,.pw-panel .pw-rep-rail:focus-visible{outline:none !important;box-shadow:none !important}',
              '.pw-rep-mark{background:rgba(245,158,11,0.16);color:inherit;border-bottom:1.5px solid rgba(245,158,11,0.45);border-radius:2px;padding:1px 0;cursor:pointer;transition:background 140ms ease,border-color 140ms ease}',
              '.pw-rep-mark[data-active="1"],.pw-rep-mark:hover{background:rgba(37,99,235,0.14);border-bottom-color:' + C.brand + '}',
              '.pw-rep-doc [data-annotated="1"]{background:rgba(245,158,11,0.16);border-radius:3px;box-shadow:inset 0 -1.5px 0 rgba(245,158,11,0.45);cursor:pointer;transition:background 140ms ease,box-shadow 140ms ease}',
              '.pw-rep-doc [data-annotated-active="1"]{background:rgba(37,99,235,0.14);box-shadow:inset 0 -1.5px 0 ' + C.brand + '}',
              '.pw-rep-comment-pop{position:absolute;z-index:3;height:28px;padding:0 11px;border:1px solid ' + C.borderStrong + ';border-radius:7px;background:' + C.text + ';color:' + C.base + ';font-size:12px;font-weight:500;font-family:inherit;cursor:pointer;box-shadow:0 6px 16px rgba(15,23,42,0.18)}',
              '.pw-rep-comment-pop:hover{filter:brightness(1.08)}',
              '.pw-rep-note{transition:border-color 140ms ease,box-shadow 140ms ease,transform 140ms ease}',
              '.pw-rep-note:hover,.pw-rep-note[data-active="1"]{border-color:' + C.borderStrong + '!important;box-shadow:0 4px 14px rgba(15,23,42,0.06)}',
              '.pw-rep-note[data-active="1"]{border-color:' + C.brand + '!important;box-shadow:0 4px 16px rgba(37,99,235,0.1)}',
              '.pw-rep-note-actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;opacity:0;transition:opacity 120ms ease}',
              '.pw-rep-note:hover .pw-rep-note-actions,.pw-rep-note:focus-within .pw-rep-note-actions,.pw-rep-note[data-editing="1"] .pw-rep-note-actions,.pw-rep-note[data-active="1"] .pw-rep-note-actions{opacity:1}',
              '@media(hover:none){.pw-rep-note-actions{opacity:1}}',
              '.pw-rep-inline-stage{position:relative;min-width:0;max-width:100%}',
              '.pw-rep-anchored-slot{position:absolute;left:0;right:0;top:0;min-width:0;max-width:100%;box-sizing:border-box;opacity:0}',
              '.pw-rep-anchored-slot[data-positioned="1"]{opacity:1}',
              '.pw-rep-anchored-slot[data-animate="1"]{transition:top 140ms cubic-bezier(.2,.8,.2,1)}',
              '.pw-rep-text-btn:hover:not(:disabled){color:' + C.text + '!important;text-decoration:underline;text-underline-offset:3px}',
              '.pw-rep-soft-btn{border-radius:6px;transition:background 120ms ease,color 120ms ease}',
              '.pw-rep-soft-btn:hover:not(:disabled){background:' + C.layer1 + '!important;color:' + C.text + '!important}',
              '.pw-rep-soft-btn-danger:hover:not(:disabled){background:rgba(197,54,57,0.07)!important;color:' + C.err + '!important}',
              '.pw-rep-outline-btn:hover:not(:disabled){background:' + C.layer1 + '!important}',
              '.pw-rep-danger-btn:hover:not(:disabled){background:rgba(197,54,57,0.07)!important}',
              '.pw-rep-rail-sticky-top{position:sticky;top:0;z-index:5;background:' + C.base + ';padding:2px 0 10px;margin-bottom:4px}',
              '.pw-rep-revise:hover:not(:disabled){filter:brightness(1.08)}',
              '.pw-rep-ref-btn:hover:not(:disabled){border-color:' + C.borderStrong + '!important;background:' + C.layer2 + '!important}',
              '.pw-rep-dir-row:hover{background:' + C.layer1 + '}',
              '.pw-rep-group-row:hover{background:' + C.layer1 + '}',
              '.pw-rep-row-remove:hover:not(:disabled){color:' + C.err + '!important;border-color:' + C.borderStrong + '!important;background:' + C.base + '!important}',
              '.pw-rep-candidate-chip:hover:not(:disabled){border-color:' + C.borderStrong + '!important;background:' + C.layer1 + '!important}',
              '.pw-rep[data-preserve-controls="1"] button[data-keep-tone="1"]:disabled{opacity:1}',
              '.pw-rep[data-preserve-controls="1"] .pw-rep-nav[data-keep-tone="1"]:disabled{opacity:1}',
              '.pw-rep[data-preserve-controls="1"] .pw-rep-link[data-keep-tone="1"]:disabled{color:' + C.brand + '}',
              '.pw-rep[data-preserve-controls="1"] .pw-switch:disabled{opacity:1}',
              '.pw-rep-rail{min-width:0;min-height:0;border-left:1px solid ' + C.border + ';padding:0 0 12px 20px;background:' + C.base + ';display:flex;flex-direction:column}',
              '@container (max-width:840px){.pw-rep-body{grid-template-columns:minmax(0,1fr)}.pw-rep-rail{border-left:0;padding-left:0;border-top:1px solid ' + C.border + ';padding-top:14px}.pw-rep-inline-stage{min-height:0!important;display:flex;flex-direction:column;gap:8px}.pw-rep-anchored-slot{position:static!important;top:auto!important;opacity:1!important}.pw-rep-rail-sticky-top{position:static;border-bottom:0;padding-bottom:6px}}',
              '.pw-rep-ghost{border:1px solid ' + C.borderStrong + ';background:' + C.base + ';color:' + C.text + ';border-radius:8px;height:32px;padding:0 12px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap}',
              '.pw-rep-ghost:hover:not(:disabled){background:' + C.layer1 + '}',
              '.pw-rep-meta-toggle{border:none;background:transparent;color:' + C.dim + ';font-size:12px;cursor:pointer;padding:2px 6px;border-radius:6px;font-family:inherit;white-space:nowrap}',
              '.pw-rep-meta-toggle:hover{background:' + C.layer1 + ';color:' + C.text + '}',
              '.pw-rep-drawer-backdrop{position:fixed;inset:0;z-index:40;background:rgba(15,23,42,0.24);display:flex;justify-content:flex-end;animation:pw-rep-fade 140ms ease}',
              '.pw-rep-drawer{width:min(720px,92vw);height:100%;background:' + C.base + ';border-left:1px solid ' + C.border + ';box-shadow:-12px 0 36px rgba(15,23,42,0.12);display:flex;flex-direction:column;min-width:0;animation:pw-rep-slide 180ms cubic-bezier(.2,.8,.2,1)}',
              '.pw-rep-drawer-tab{border:none;background:transparent;color:' + C.dim + ';padding:10px 2px;font-size:13px;font-weight:500;cursor:pointer;position:relative;font-family:inherit;white-space:nowrap}',
              '.pw-rep-drawer-tab:hover{color:' + C.text + '}',
              '.pw-rep-drawer-tab[aria-selected="true"]{color:' + C.text + ';font-weight:600}',
              '.pw-rep-drawer-tab[aria-selected="true"]::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;background:' + C.brand + ';border-radius:2px}',
              '.pw-rep-drawer-close{border:none;background:transparent;color:' + C.dim + ';width:32px;height:32px;border-radius:8px;font-size:20px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
              '.pw-rep-drawer-close:hover{background:' + C.layer1 + ';color:' + C.text + '}',
              '@keyframes pw-rep-fade{from{opacity:0}to{opacity:1}}',
              '@keyframes pw-rep-slide{from{transform:translateX(24px);opacity:.6}to{transform:translateX(0);opacity:1}}',
              '@container (max-width:600px){.pw-rep-back{order:2;margin-right:0!important;margin-left:8px}.pw-rep-name-row{grid-template-columns:minmax(0,1fr)!important;gap:6px!important}.pw-rep-sched-row{flex-direction:column;align-items:stretch!important;gap:8px!important}}',
              '.pw-rep-annotations textarea:focus{outline:none;box-shadow:none}',
        ].join('\n')),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '报告'),
              h('div', { style: S.headerActions },
                h('button', {
                  type: 'button',
                  style: primaryMuted ? S.primaryDisabled : S.primary,
                  title: scope === 'project' ? '生成当前项目周报' : undefined,
                  disabled: blocked || generateUnavailable,
                  'data-keep-tone': primaryMuted ? undefined : '1',
                  onClick: generate,
                }, busy === 'generate' ? '生成中…' : '立即生成'),
                h('button', {
                  type: 'button',
                  ref: settingsButtonRef,
                  className: 'pw-rep-header-btn pw-rep-header-settings',
                  'aria-expanded': settingsOpen,
                  'aria-controls': settingsOpen ? 'report-settings-drawer' : undefined,
                  'aria-haspopup': 'dialog',
                  onClick: () => openSettings(),
                }, '设置'),
              ),
            ),
          ),

          h('div', { style: S.toolbar, className: 'pw-report-toolbar', 'aria-busy': loading },
            h('div', { style: S.filters },
              h('div', { style: S.scopeTabs, role: 'group', 'aria-label': '报告空间' }, SCOPES.map((item) =>
                h('button', { key: item.key, type: 'button', className: 'pw-rep-scope', 'data-on': item.key === scope ? '1' : '0', 'aria-pressed': item.key === scope, onClick: () => switchScope(item.key) }, item.label),
              )),
              scope !== 'project'
                ? h('div', { style: S.tabs, role: 'group', 'aria-label': '报告周期' }, PERIODS.map((item) =>
                    h('button', { key: item.key, type: 'button', className: 'pw-rep-tab', 'data-on': item.key === period ? '1' : '0', 'aria-pressed': item.key === period, onClick: () => switchPeriod(item.key) }, item.label),
                  ))
                : projectReports.length > 4
                  ? h('select', {
                      className: 'pw-rep-project-select',
                      'aria-label': '选择项目',
                      value: currentProject?.path || '',
                      onChange: event => selectProject(event.target.value),
                    }, projectReports.map(item => h('option', { key: item.path, value: item.path }, item.name + (item.hasReport ? ' · 已生成' : ''))))
                  : projectReports.length > 0
                    ? h('div', { style: S.projectTabs, role: 'group', 'aria-label': '项目' }, projectReports.map((item) => {
                        const selected = item.path === currentProject?.path
                        return h('button', {
                          key: item.path,
                          type: 'button',
                          className: 'pw-rep-tab pw-rep-project-tab',
                          'data-on': selected ? '1' : '0',
                          'aria-pressed': selected,
                          'aria-current': selected ? 'true' : undefined,
                          'aria-label': item.name,
                          title: item.path,
                          onClick: () => selectProject(item.path),
                        },
                          h('span', { className: 'pw-rep-project-dot', style: { background: item.hasReport ? C.ok : C.borderStrong }, 'aria-hidden': true }),
                          h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
                        )
                      }))
                    : null,
            ),
            h('div', { style: S.navGroup },
              status && !status.isCurrent
                ? h('button', { type: 'button', className: 'pw-rep-link pw-rep-back', style: { marginRight: 8 }, disabled: loading, 'data-keep-tone': navigating ? '1' : undefined, onClick: () => navigate({ ...requested.current, key: null }) }, '回到当前')
                : null,
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '上一期', disabled: loading || !status?.prevKey, 'data-keep-tone': navigating && status?.prevKey ? '1' : undefined, onClick: () => move(-1) }, h(Chevron, { dir: 'left' })),
              h('span', { style: S.dateText }, rangeText),
              short.weekday ? h('span', { style: S.weekday }, short.weekday) : null,
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '下一期', disabled: loading || !status?.nextKey || status.isCurrent, 'data-keep-tone': navigating && status?.nextKey && !status.isCurrent ? '1' : undefined, onClick: () => move(1) }, h(Chevron, { dir: 'right' })),
            ),
          ),

          h('div', { role: 'status', style: S.screenReaderStatus }, loading && status ? '正在切换报告' : ''),
          h('div', { style: S.content, className: 'pw-report-content', 'aria-busy': loading },
            note && !note.area && note.tone !== 'err' ? h(Notice, { note }) : null,
            note && !note.area && note.tone === 'err'
              ? h('div', { style: S.alert, className: 'pw-rep-alert' },
                  h('span', { role: 'alert', style: S.alertText }, note.text),
                  h('button', { type: 'button', className: 'pw-rep-alert-close', style: S.alertClose, 'aria-label': '关闭提示', onClick: () => setNote(null) }, '×'))
              : null,

            h('section', { style: { ...S.section, padding: '18px 24px' }, className: 'pw-panel-section pw-record', 'aria-label': recordTitle },
              h('div', { style: S.recordBar },
                h('div', { style: S.recordBarLeft },
                  h('span', {
                    style: {
                      width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto',
                      background: !hasReport ? C.borderStrong : incomplete ? C.warn : C.ok,
                    },
                    'aria-hidden': true,
                  }),
                  h('h2', { style: S.sectionTitle }, recordTitle),
                  hasReport
                    ? h('span', { style: S.recordMetaInline },
                        when(status.drafts?.[0]?.at),
                        ' · ',
                        h('span', { style: { color: incomplete ? C.warn : C.dim } }, incomplete ? '数据不完整' : '已生成'),
                        summaryStats.length ? ' · ' + summaryStats.map(item => item.label + ' ' + item.value).join(' · ') : '',
                      )
                    : h('span', { style: S.recordMetaInline },
                        status
                          ? (scope === 'project' && !projectReports.length ? '尚未添加项目' : '本期尚未生成')
                          : '读取中…',
                      ),
                ),
                hasReport && (recordStats.length > 0 || status.filePath)
                  ? h('button', {
                      type: 'button',
                      className: 'pw-rep-meta-toggle',
                      'aria-expanded': metaOpen,
                      onClick: () => setMetaOpen(open => !open),
                    }, metaOpen ? '收起详情' : '文件与统计')
                  : null,
              ),

              metaOpen && hasReport
                ? h('div', { style: S.metaDetailBox },
                    recordStats.length
                      ? h('div', { style: S.statLine, className: 'pw-panel-stats' }, recordStats.map(item =>
                          h('span', { key: item.label }, item.label, h('b', { style: { ...S.num, color: C[item.tone] || C.text } }, item.value)),
                        ))
                      : null,
                    status.filePath
                      ? h('div', { style: { ...S.fileRow, marginTop: recordStats.length ? 4 : 0 }, className: 'pw-report-file' },
                          h('span', { style: S.filePath }, status.filePath),
                        )
                      : null,
                  )
                : null,

              incomplete
                ? h('div', { role: 'alert', style: { ...S.issues, marginTop: 10 } },
                    '数据可能不完整：', [
                      ...sourceErrors.map(item => item.message || item.error || '来源读取失败'),
                      unreadableCount ? '有 ' + unreadableCount + ' 条会话或档案读取失败' : null,
                    ].filter(Boolean).join('；'))
                : null,

              !hasReport && status && scope === 'project' && !projectReports.length
                ? h('div', { style: S.emptyActionBox },
                    h('span', { style: { fontSize: 13, color: C.dim } }, '尚未配置项目周报'),
                    h('button', { type: 'button', className: 'pw-rep-ghost', onClick: () => openSettings('project-reports') }, '配置项目'),
                  )
                : null,

              hasReport && status.text
                ? h('div', { className: 'pw-rep-body' },
                    h('div', { className: 'pw-rep-preview-wrap' },
                      h('div', {
                        style: S.preview,
                        className: 'pw-rep-preview',
                        id: 'report-preview',
                        tabIndex: -1,
                        ref: previewRef,
                        onKeyUp: captureSelection,
                        onClick: (event) => {
                          const sel = selectionOf(event.currentTarget)
                          if (sel && !sel.isCollapsed && sel.toString().trim()) return
                          const targetEl = event.target?.closest?.('[data-annotated-id]')
                          const id = targetEl?.getAttribute?.('data-annotated-id')
                          if (id) focusAnnotationCard(id)
                        },
                        onScroll: () => setSelectionPop(null),
                      }, h(ReportDocument, { text: status.text, highlights: docHighlights, onHighlightClick: focusAnnotationCard })),
                      selectionPop && annotationDraft && !annotationOpen && !loading
                        ? h('button', {
                            type: 'button',
                            className: 'pw-rep-comment-pop',
                            style: { top: selectionPop.top, left: selectionPop.left },
                            onMouseDown: (event) => event.preventDefault(),
                            onClick: () => { setSelectionPop(null); setAnnotationOpen(true) },
                          }, '批注')
                        : null,
                    ),
                    h('div', { className: 'pw-rep-rail pw-rep-annotations', 'data-empty': !annotations.length && !annotationOpen ? '1' : undefined, ref: railRef, role: 'region', 'aria-label': '批注', tabIndex: 0 },
                      h('div', { className: 'pw-rep-rail-sticky-top' },
                        h('div', { style: S.annotationsHead },
                          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                            h('span', { style: { fontWeight: 600, color: C.text, fontSize: 13 } }, '批注'),
                            pendingAnnotations.length > 0 ? h('span', { style: S.annotationCount }, pendingAnnotations.length) : null,
                          ),
                          h('div', { style: S.annotationsHeadActions },
                            h('button', {
                              type: 'button',
                              className: 'pw-rep-soft-btn',
                              style: S.annotationAdd,
                              ref: addButtonRef,
                              'aria-label': '整篇批注',
                              title: '添加整篇批注',
                              disabled: Boolean(busy || loading || annotationOpen || annotationBusy),
                              'data-keep-tone': navigating && annotationAddReady ? '1' : undefined,
                              onClick: startOverall,
                            }, '＋ 整篇'),
                            pendingAnnotations.length > 0
                              ? h('button', {
                                  type: 'button',
                                  className: 'pw-rep-revise',
                                  style: S.annotationRevise,
                                  title: '按 ' + pendingAnnotations.length + ' 条批注修改报告',
                                  disabled: Boolean(busy || loading || annotationBusy || annotationOpen || annotationEditing || dirPicker),
                                  'data-keep-tone': navigating && annotationReviseReady ? '1' : undefined,
                                  onClick: revise,
                                }, busy === 'revise' ? '修改中…' : '按批注修改')
                              : null,
                          ),
                        ),
                      ),
                      annotationDraft?.kind === 'overall' ? composer : null,
                      pendingOverall.length ? h('div', { style: S.annotationList, className: 'pw-rep-pending-overall' }, pendingOverall.map(renderAnnotation)) : null,
                      !pendingAnnotations.length && !annotationOpen ? h('div', { style: S.annotationEmpty },
                            h('div', null, annotations.length ? '暂无待修改批注' : '还没有批注'),
                            !annotations.length ? h('div', { style: S.annotationEmptyHint }, '划选左侧文字即可就近批注') : null,
                          ) : null,
                      h('div', {
                        key: currentTargetKey,
                        ref: inlineStageRef,
                        className: 'pw-rep-inline-stage pw-rep-pending-inline',
                        style: { marginTop: pendingOverall.length || annotationDraft?.kind === 'overall' ? 10 : 0 },
                      },
                        pendingInline.map(item => h('div', {
                          key: item.id,
                          'data-slot-key': item.id,
                          className: 'pw-rep-anchored-slot',
                        }, renderAnnotation(item))),
                        annotationOpen && annotationDraft?.kind === 'inline'
                          ? h('div', {
                              key: '__composer__',
                              'data-slot-key': '__composer__',
                              className: 'pw-rep-anchored-slot',
                              style: { top: (annotationDraft.anchorTop || 0) + 'px' },
                            }, composer)
                          : null,
                      ),
                      historyAnnotations.length ? h('div', { style: { marginTop: 18, paddingTop: 12, borderTop: '1px solid ' + C.border } },
                        h('button', {
                          type: 'button', className: 'pw-rep-text-btn', style: S.historyToggle,
                          'aria-expanded': showHistory,
                          onClick: () => setShowHistory(value => !value),
                        }, h('span', null, '已用于修改的批注 · ' + historyAnnotations.length), h('span', null, showHistory ? '收起' : '展开')),
                        showHistory ? h('div', { style: { ...S.annotationList, marginTop: 8 } }, historyAnnotations.map(renderAnnotation)) : null,
                      ) : null,
                    ),
                  )
                : null,
            ),
          ),
        ),

        settingsOpen
          ? h('div', {
              className: 'pw-rep-drawer-backdrop',
              onMouseDown: (event) => {
                if (event.target === event.currentTarget) closeSettings()
              },
            },
            h('aside', {
              id: 'report-settings-drawer',
              className: 'pw-rep-drawer',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '报告设置',
            },
              h('div', { style: S.drawerHeader },
                h('div', { style: S.drawerHeaderTop },
                  h('h2', { style: S.drawerTitle }, '报告设置'),
                  h('button', {
                    type: 'button',
                    ref: drawerCloseRef,
                    className: 'pw-rep-drawer-close',
                    'aria-label': '关闭设置',
                    onClick: closeSettings,
                  }, '×'),
                ),
                h('div', { style: S.drawerTabs, role: 'tablist', 'aria-label': '设置分类' },
                  SETTINGS_TABS.map((tab, index) => h('button', {
                    key: tab.key,
                    type: 'button',
                    role: 'tab',
                    className: 'pw-rep-drawer-tab',
                    'aria-selected': settingsTab === tab.key,
                    tabIndex: settingsTab === tab.key ? 0 : -1,
                    onClick: () => setSettingsTab(tab.key),
                    onKeyDown: (event) => {
                      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                      event.preventDefault()
                      const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + SETTINGS_TABS.length) % SETTINGS_TABS.length
                      setSettingsTab(SETTINGS_TABS[nextIndex].key)
                    },
                  }, tab.label)),
                ),
              ),
              h('div', { style: S.drawerBody, role: 'tabpanel' },
                settingsTab === 'scopes' ? drawerScopesContent
                  : settingsTab === 'project-reports' ? drawerProjectReportsContent
                    : settingsTab === 'names' ? drawerNamesContent
                      : settingsTab === 'schedules' ? drawerSchedulesContent
                        : drawerIOContent,
              ),
            ),
          )
          : null,
      )
    }

    const refChipBase = { display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden', padding: '2px 8px', borderRadius: 6, fontSize: 11, lineHeight: '18px' }
    const S = {
      ...BASE_STYLES,
      content: { display: 'block' },
      headerActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
      screenReaderStatus: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
      scopeTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 8, background: C.layer2 },
      toolbar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '0 0 18px' },
      filters: { display: 'inline-flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', minWidth: 0 },
      tabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2 },
      projectTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2, maxWidth: '100%', flexWrap: 'wrap' },
      navGroup: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      dateText: { fontSize: 14, fontWeight: 500, color: C.text, letterSpacing: '-0.01em' },
      weekday: { fontSize: 12, color: C.dim },
      recordBar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px 16px', flexWrap: 'wrap' },
      recordBarLeft: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 },
      recordMetaInline: { fontSize: 12, color: C.dim, lineHeight: '22px' },
      metaDetailBox: { marginTop: 10, padding: '10px 12px', borderRadius: 8, background: C.layer1, display: 'flex', flexDirection: 'column', gap: 4 },
      emptyActionBox: { marginTop: 14, paddingTop: 14, borderTop: '1px solid ' + C.border, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      fileRow: { display: 'flex', alignItems: 'center', gap: '4px 16px', flexWrap: 'wrap' },
      filePath: { flex: '1 1 220px', minWidth: 0, fontSize: 12, color: C.dim, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 20 + 'px' },
      preview: { borderRadius: 10, background: C.base, padding: '0 8px 12px 0', outline: 'none' },
      alert: { display: 'flex', alignItems: 'flex-start', gap: 12, padding: '12px 16px', marginBottom: 16, border: '1px solid ' + C.border, borderLeft: '3px solid ' + C.err, borderRadius: 10, background: C.base, color: C.text, fontSize: 13, lineHeight: 1.7 },
      alertText: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
      alertClose: { border: 'none', background: 'transparent', color: C.dim, fontSize: 16, lineHeight: 1, padding: '2px 4px', cursor: 'pointer', fontFamily: 'inherit' },
      annotationsHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 28, fontSize: 12, color: C.dim },
      annotationsHeadActions: { display: 'inline-flex', alignItems: 'center', gap: 10, flexShrink: 0 },
      annotationCount: { fontSize: 11, fontWeight: 500, color: C.dim, background: C.layer2, borderRadius: 999, padding: '0 6px', lineHeight: '18px' },
      annotationComposer: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden', padding: '10px 12px', borderRadius: 10, background: C.base, border: '1px solid ' + C.borderStrong, boxShadow: '0 6px 20px rgba(15, 23, 42, 0.08)' },
      annotationComposerQuote: { paddingLeft: 8, borderLeft: '2px solid rgba(245, 158, 11, 0.55)', fontSize: 12, color: C.dim, lineHeight: 1.45, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      annotationInput: { display: 'block', width: '100%', border: 'none', background: 'transparent', color: C.text, borderRadius: 4, padding: '2px 0', fontSize: 13, fontFamily: 'inherit', lineHeight: 1.6, boxSizing: 'border-box', resize: 'none', minHeight: 48 },
      annotationActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, justifyContent: 'flex-end', paddingTop: 6, borderTop: '1px solid ' + C.border },
      annotationTextAction: { border: 'none', background: 'transparent', color: C.dim, fontSize: 12, padding: '4px 7px', lineHeight: 1.2, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      annotationSave: { border: '1px solid ' + C.text, borderRadius: 6, background: C.base, color: C.text, fontSize: 12, fontWeight: 500, height: 26, padding: '0 11px', cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      annotationFooter: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 2 },
      annotationDelete: { flexShrink: 0, whiteSpace: 'nowrap', border: '1px solid ' + C.err, borderRadius: 6, background: C.base, color: C.err, fontSize: 12, fontWeight: 500, padding: '0 10px', height: 26, cursor: 'pointer', fontFamily: 'inherit' },
      annotationHint: { fontSize: 11, color: C.faint },
      annotationEmpty: { padding: '20px 8px', textAlign: 'center', fontSize: 12, color: C.dim, lineHeight: 1.7 },
      annotationEmptyHint: { fontSize: 11, color: C.faint, marginTop: 2 },
      annotationList: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4, minWidth: 0 },
      annotationItem: { padding: '10px 12px', borderRadius: 10, border: '1px solid ' + C.border, background: C.base, display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden' },
      annotationQuoteRow: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 },
      annotationQuote: { flex: 1, minWidth: 0, border: 'none', background: 'transparent', padding: '0 0 0 8px', borderLeft: '2px solid rgba(245, 158, 11, 0.5)', textAlign: 'left', fontFamily: 'inherit', fontSize: 12, color: C.dim, lineHeight: 1.5, cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      annotationKindTag: { fontSize: 11, fontWeight: 500, color: C.dim, background: C.layer1, borderRadius: 5, padding: '1px 6px', lineHeight: '16px' },
      annotationNote: { fontSize: 13, color: C.text, lineHeight: 1.65, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      annotationMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 11, color: C.dim },
      annotationError: { fontSize: 12, color: C.err, lineHeight: 1.5, marginTop: 2 },
      annotationTag: { flexShrink: 0, fontSize: 11, color: C.dim, background: C.layer1, borderRadius: 999, padding: '1px 7px', lineHeight: '16px' },
      annotationAdd: { border: 'none', background: 'transparent', color: C.dim, fontSize: 12, lineHeight: 1.2, padding: '4px 7px', cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center' },
      annotationRevise: { height: 26, padding: '0 10px', borderRadius: 6, border: '1px solid ' + C.brand, background: C.brand, color: C.onBrand, fontSize: 12, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap', flexShrink: 0 },
      historyToggle: { width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', border: 'none', background: 'transparent', color: C.dim, fontSize: 12, cursor: 'pointer', padding: '2px 0', fontFamily: 'inherit' },
      refEditorBox: { display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 6, borderTop: '1px dashed ' + C.border, minWidth: 0, maxWidth: '100%' },
      refEditorList: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, maxWidth: '100%' },
      refEditorItem: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0, maxWidth: '100%' },
      refPathInput: { width: '100%', minWidth: 0, border: 'none', background: 'transparent', color: C.text, padding: '2px 0', fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', lineHeight: 1.5, boxSizing: 'border-box', outline: 'none' },
      refChipWrap: { display: 'flex', flexWrap: 'wrap', gap: 5, minWidth: 0, maxWidth: '100%' },
      refChip: { ...refChipBase, background: C.layer1, border: '1px solid ' + C.border, color: C.text },
      refChipBtn: { ...refChipBase, background: C.layer1, border: '1px solid ' + C.border, color: C.text, cursor: 'pointer', fontFamily: 'inherit' },
      refChipActive: { ...refChipBase, background: C.layer2, border: '1px solid ' + C.borderStrong, color: C.text, cursor: 'pointer', fontFamily: 'inherit' },
      refChipWarn: { ...refChipBase, background: 'rgba(197, 54, 57, 0.06)', border: '1px solid rgba(197, 54, 57, 0.25)', color: C.err },
      refChipKind: { fontSize: 10, fontWeight: 600, color: C.dim, flexShrink: 0 },
      refChipKindWarn: { fontSize: 10, fontWeight: 700, color: C.err, flexShrink: 0 },
      refChipName: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      refChipMeta: { flexShrink: 0, color: C.dim },
      refChipCaret: { flexShrink: 0, fontSize: 10, color: C.dim, marginLeft: 1 },
      refChipDirTrigger: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, flex: '0 1 auto', border: 'none', background: 'transparent', padding: 0, color: 'inherit', fontSize: 'inherit', fontFamily: 'inherit', cursor: 'pointer', overflow: 'hidden' },
      refChipRemove: { border: 'none', background: 'transparent', color: C.dim, fontSize: 13, lineHeight: 1, padding: '0 0 0 2px', cursor: 'pointer', flexShrink: 0, fontFamily: 'inherit' },
      dirPickerBox: { borderRadius: 8, border: '1px solid ' + C.border, background: C.base, padding: '6px 8px', display: 'grid', gap: 6 },
      dirPickerInline: { borderRadius: 7, background: C.layer1, padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: 2 },
      dirPickerList: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 168, overflowY: 'auto' },
      dirPickerRow: { display: 'flex', alignItems: 'center', gap: 7, padding: '4px 6px', borderRadius: 6, cursor: 'pointer', fontSize: 12, color: C.text, lineHeight: 1.4, minWidth: 0 },
      dirPickerCheck: { margin: 0, flexShrink: 0, cursor: 'pointer' },
      dirPickerName: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      dirPickerFooter: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 6, borderTop: '1px solid ' + C.border },
      drawerHeader: { padding: '20px 28px 0', borderBottom: '1px solid ' + C.border, flexShrink: 0, background: C.base },
      drawerHeaderTop: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 14 },
      drawerTitle: { margin: 0, fontSize: 17, fontWeight: 650, color: C.text, letterSpacing: '-0.01em' },
      drawerTabs: { display: 'flex', gap: 24, alignItems: 'center', overflowX: 'auto' },
      drawerBody: { flex: 1, overflowY: 'auto', padding: '24px 28px 36px', minHeight: 0 },
      drawerStack: { display: 'flex', flexDirection: 'column', gap: 20 },
      drawerBlock: { display: 'flex', flexDirection: 'column', gap: 10 },
      drawerBlockDivider: { display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 20, borderTop: '1px solid ' + C.border },
      drawerBlockTitle: { fontSize: 13, fontWeight: 600, color: C.text, lineHeight: '20px' },
      drawerEmpty: { fontSize: 12, color: C.dim, padding: '14px 16px', borderRadius: 10, border: '1px solid ' + C.border, background: C.layer1, lineHeight: 1.6 },
      groupCard: { border: '1px solid ' + C.border, borderRadius: 10, background: C.base, overflow: 'hidden' },
      groupRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '11px 14px', minWidth: 0, transition: 'background 120ms ease' },
      groupRowMain: { display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, flexWrap: 'wrap' },
      groupPathText: { fontSize: 13, lineHeight: '20px', color: C.text, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflowWrap: 'anywhere', minWidth: 0 },
      groupSubPath: { fontSize: 12, lineHeight: '18px', color: C.dim, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflowWrap: 'anywhere' },
      groupEmpty: { padding: '14px 16px', fontSize: 12, color: C.dim, lineHeight: 1.7 },
      groupAddRow: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px 8px 14px', background: C.layer1 },
      groupAddInput: { flex: 1, minWidth: 0, border: 'none', background: 'transparent', color: C.text, padding: 0, height: 30, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', outline: 'none' },
      rowRemoveBtn: { flexShrink: 0, height: 28, padding: '0 10px', borderRadius: 6, border: '1px solid ' + C.border, background: C.base, color: C.dim, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' },
      statusDim: { fontSize: 12, color: C.dim, flexShrink: 0 },
      statusOk: { fontSize: 12, color: C.ok, flexShrink: 0 },
      statusWarn: { fontSize: 12, color: C.warn, flexShrink: 0 },
      candidateWrap: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 },
      candidateChip: { display: 'inline-flex', alignItems: 'center', gap: 5, height: 32, padding: '0 12px', borderRadius: 8, border: '1px solid ' + C.border, background: C.base, color: C.text, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer', transition: 'background 120ms ease, border-color 120ms ease' },
      nameTableHead: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.05fr)', gap: 16, padding: '9px 14px', background: C.layer1, borderBottom: '1px solid ' + C.border, fontSize: 12, color: C.dim },
      nameTableRow: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.05fr)', gap: 16, alignItems: 'center', padding: '10px 14px', borderTop: '1px solid ' + C.border },
      nameTableInput: { width: '100%', minWidth: 0, height: 34, padding: '0 10px', border: '1px solid ' + C.border, borderRadius: 7, background: C.base, color: C.text, fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box' },
      saveBar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 14px', borderRadius: 10, background: C.layer1, border: '1px solid ' + C.border, marginTop: 6 },
      schedRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, padding: '11px 14px', background: C.base },
      schedInfo: { minWidth: 0, flex: 1 },
      schedLabel: { fontSize: 13, fontWeight: 550, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      schedMeta: { fontSize: 11, color: C.dim, marginTop: 2 },
      schedControls: { display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 },
      schedCron: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 7, padding: '0 10px', height: 32, width: 144, fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', boxSizing: 'border-box' },
      doc: { fontSize: 14, lineHeight: 1.85, color: C.text, wordBreak: 'break-word', overflowWrap: 'anywhere' },
      docH1: { fontSize: 24, lineHeight: 1.4, fontWeight: 650, letterSpacing: '-0.02em', marginTop: 0, marginBottom: 24 },
      docH2: { fontSize: 17, lineHeight: 1.5, fontWeight: 650, color: C.text, marginTop: 28, marginBottom: 10 },
      docH3: { fontSize: 14, lineHeight: 1.6, fontWeight: 600, color: C.text, marginTop: 18, marginBottom: 6 },
      docQuote: { fontSize: 12, color: C.dim, paddingLeft: 10, borderLeft: '2px solid ' + C.border, marginBottom: 10 },
      docP: { margin: '0 0 7px', minWidth: 0 },
      docBullet: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0' },
      bullet: { color: C.dim, flex: '0 0 14px', textAlign: 'center', lineHeight: '23px' },
      bulletNumber: { color: C.dim, flex: '0 0 24px', textAlign: 'right', lineHeight: '23px', fontVariantNumeric: 'tabular-nums' },
      docBulletText: { flex: 1, minWidth: 0 },
      docTable: { width: '100%', borderCollapse: 'collapse', margin: '2px 0 14px', fontSize: 13, lineHeight: 1.65 },
      docTh: { textAlign: 'left', fontWeight: 600, padding: '7px 10px', borderBottom: '1px solid ' + C.borderStrong, background: C.layer1, verticalAlign: 'top' },
      docTd: { padding: '7px 10px', borderBottom: '1px solid ' + C.border, verticalAlign: 'top' },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, background: C.layer1, borderRadius: 4, padding: '1px 4px', wordBreak: 'break-all' },
    }

    // 共享面板组件：在各插件内独立打包，保持实现一致。
    function createPanelUI(React) {
      const h = React.createElement
      const C = {
        base: 'var(--dsw-alias-bg-base, #ffffff)',
        layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
        layer2: 'var(--dsw-alias-bg-layer-2, #eef0f4)',
        border: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
        borderStrong: 'var(--dsw-alias-border-l2, rgba(0,0,0,0.16))',
        text: 'var(--dsw-alias-label-primary, #111827)',
        dim: 'var(--dsw-alias-label-secondary, #596579)',
        faint: 'var(--dsw-alias-label-tertiary, rgba(17,24,39,0.45))',
        brand: 'var(--dsw-alias-brand-primary, #2563eb)',
        onBrand: 'var(--dsw-alias-bg-base, #fff)',
        ok: 'var(--dsw-alias-state-success-primary, #16804a)',
        warn: 'var(--dsw-alias-state-warn-primary, #946200)',
        err: 'var(--dsw-alias-state-error-primary, #c53639)',
      }
      const mono = 'ui-monospace, SFMono-Regular, Consolas, monospace'
      const primary = { border: '1px solid ' + C.brand, background: C.brand, color: C.onBrand, borderRadius: 9, padding: '0 20px', height: 38, minWidth: 94, fontSize: 13, fontWeight: 550, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' }
      const S = {
        input: { flex: 1, minWidth: 0, border: '1px solid ' + C.border, background: C.base, color: C.text, borderRadius: 8, padding: '0 12px', height: 36, fontSize: 12, fontFamily: 'inherit', boxSizing: 'border-box' },
        root: { height: '100%', overflow: 'auto', scrollbarGutter: 'stable', overflowAnchor: 'none', background: C.layer1, color: C.text, fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, containerType: 'inline-size' },
        shell: { maxWidth: 1120, margin: '0 auto', padding: '32px 36px 64px', boxSizing: 'border-box', width: '100%' },
        header: { paddingBottom: 16 },
        headerTop: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, flexWrap: 'wrap' },
        title: { margin: 0, fontSize: 26, fontWeight: 650, letterSpacing: '-0.025em', lineHeight: 1.3 },
        subtitle: { marginTop: 8, fontSize: 12, color: C.dim, lineHeight: 1.8 },
        metaLine: { marginTop: 8, fontSize: 12, color: C.dim },
        section: { padding: 24, marginBottom: 16, border: '1px solid ' + C.border, borderRadius: 14, background: C.base, minWidth: 0 },
        head: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' },
        headText: { flex: '1 1 180px', minWidth: 0 },
        sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600, lineHeight: '24px', display: 'flex', alignItems: 'center' },
        desc: { marginTop: 4, fontSize: 12, color: C.dim, lineHeight: 1.8, maxWidth: 640 },
        tools: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
        body: { marginTop: 18 },
        primary,
        primaryDisabled: { ...primary, border: '1px solid ' + C.border, background: C.layer2, color: C.dim, cursor: 'default', opacity: 1 },
        ghost: { border: '1px solid ' + C.borderStrong, background: C.base, color: C.text, borderRadius: 8, padding: '0 14px', height: 34, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
        time: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '0 10px', height: 34, fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box' },
        cron: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '0 10px', height: 34, width: 152, fontSize: 13, fontFamily: mono, boxSizing: 'border-box' },
        pathRow: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 56px', alignItems: 'center', gap: 8, minHeight: 42, minWidth: 0 },
        pathField: { display: 'flex', alignItems: 'center', gap: 12, minHeight: 42, padding: '6px 8px 6px 12px', borderRadius: 8, background: C.layer1 },
        fieldPath: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: '22px', color: C.text, fontFamily: mono, overflowWrap: 'anywhere' },
        fieldAction: { width: 56, height: 30, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, border: '1px solid ' + C.border, borderRadius: 6, background: C.base, color: C.dim, fontSize: 12, fontFamily: 'inherit', lineHeight: '20px', cursor: 'pointer', flex: '0 0 auto' },
        pathInput: { flex: 1, minWidth: 0, border: 'none', background: 'transparent', color: C.text, padding: 0, height: 26, fontSize: 13, fontFamily: mono },
        list: { display: 'flex', flexDirection: 'column', gap: 16 },
        empty: { fontSize: 13, color: C.dim, padding: '8px 0', lineHeight: '22px' },
        settings: { marginTop: 24 },
        settingsSummary: { cursor: 'pointer', fontSize: 13, fontWeight: 550, color: C.dim, padding: '12px 0 18px', userSelect: 'none' },
        statLine: { display: 'flex', gap: '4px 20px', flexWrap: 'wrap', fontSize: 12, color: C.dim, lineHeight: '22px' },
        num: { fontSize: 13, fontWeight: 600, color: C.text, marginLeft: 6, fontVariantNumeric: 'tabular-nums' },
        issues: { fontSize: 12, color: C.text, lineHeight: 1.7, overflowWrap: 'anywhere', borderLeft: '2px solid ' + C.warn, paddingLeft: 8 },
        note: { minHeight: 22, marginBottom: 8, width: '100%', fontSize: 12, lineHeight: '22px', color: C.dim, overflowWrap: 'anywhere' },
      }
      const css = [
        '.pw-panel *{box-sizing:border-box}',
        '.pw-panel button,.pw-panel input,.pw-panel select,.pw-panel textarea{font-family:inherit}',
        '.pw-panel textarea:focus,.pw-panel textarea:focus-visible{outline:none;border-color:' + C.borderStrong + ';box-shadow:0 0 0 3px ' + C.layer1 + '}',
        '.pw-panel button:not(:disabled):hover{filter:brightness(.97)}',
        '@media(prefers-reduced-motion:reduce){.pw-panel *{transition:none!important;scroll-behavior:auto!important}}',
        '.pw-panel button,.pw-panel input,.pw-panel select,.pw-panel summary,.pw-panel textarea{transition:background .15s,border-color .15s,box-shadow .15s}',
        '.pw-panel :is(button,input,select,summary):focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
        '.pw-panel :is(input,select):focus-visible{outline:none;border-color:' + C.borderStrong + ';box-shadow:0 0 0 3px ' + C.layer1 + '}',
        '.pw-panel button:disabled{cursor:default}',
        '.pw-panel button:disabled:not(.pw-path-remove){opacity:.45}',
        '.pw-panel .pw-panel-stats>span{white-space:nowrap}',
        '.pw-panel details[open]>summary{color:' + C.text + '}',
        '.pw-panel .pw-path-remove{opacity:0;pointer-events:none}',
        '.pw-panel .pw-path-row:hover .pw-path-remove:not(:disabled),.pw-panel .pw-path-row:focus-within .pw-path-remove:not(:disabled){opacity:1;pointer-events:auto}',
        '.pw-panel .pw-path-field:focus-within{box-shadow:inset 0 0 0 1px ' + C.borderStrong + '}',
        '.pw-panel .pw-path-add:focus-within{box-shadow:inset 0 0 0 1px ' + C.border + '}',
        '.pw-panel .pw-path-add-button:focus-visible{outline:none;box-shadow:inset 0 0 0 1px ' + C.border + '}',
        '.pw-panel .pw-path-field input:focus-visible{outline:none}',
        '.pw-panel .pw-path-row button:hover:not(:disabled){background:' + C.base + '}',
        '.pw-panel .pw-path-list>.pw-path-row{position:relative}',
        '.pw-panel .pw-path-list>.pw-path-row+.pw-path-row::before{content:"";position:absolute;left:12px;right:76px;top:-8px;border-top:1px dashed ' + C.border + ';opacity:.65;pointer-events:none}',
        '@media(hover:none){.pw-panel .pw-path-remove:not(:disabled){opacity:1;pointer-events:auto}}',
        '@container (max-width:600px){.pw-panel .pw-panel-shell{padding:24px 16px 40px!important}.pw-panel .pw-panel-section:not(.pw-record){padding:18px!important}.pw-panel .pw-record{padding:14px 18px!important}}',
      ].join('\n')
      function Section({ title, desc, meta, tools, body, badge }) {
        return h('section', { style: S.section, className: 'pw-panel-section' },
          h('div', { style: S.head },
            h('div', { style: S.headText },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
                h('h2', { style: { ...S.sectionTitle, flexShrink: 0 } }, title, badge ? h('span', { style: { marginLeft: 8, fontSize: 12, fontWeight: 400, color: C.dim } }, badge) : null),
                meta ? h('span', { style: { fontSize: 12, color: C.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, meta) : null),
              desc ? h('div', { style: S.desc }, desc) : null),
            tools ? h('div', { style: S.tools }, tools) : null),
          body ? h('div', { style: S.body }, body) : null)
      }
      function Record({ title, time, status, tone, empty = '暂无记录', stats = [], body, action }) {
        const items = stats.filter(Boolean)
        const details = React.Children.toArray(body)
        return h('section', { style: { ...S.section, padding: '16px 24px' }, className: 'pw-panel-section pw-record', 'aria-label': title },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px 16px' } },
            h('h2', { style: S.sectionTitle }, title),
            h('div', { className: 'pw-record-meta', style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 12, color: C.dim, lineHeight: '22px' } },
              time ? h('span', null, time) : null,
              time && status ? h('span', { 'aria-hidden': true }, '·') : null,
              h('span', { style: { color: C[tone] || C.dim } }, status || (!time ? empty : null)),
              action ? h('span', { style: { display: 'inline-flex', marginLeft: 4 } }, action) : null)),
          items.length ? h('div', { style: { ...S.statLine, marginTop: 8 }, className: 'pw-panel-stats' }, items.map(item =>
            h('span', { key: item.label }, item.label, h('b', { style: { ...S.num, color: C[item.tone] || C.text } }, item.value)))) : null,
          details.length ? h('div', { className: 'pw-record-body', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } }, details) : null)
      }
      function Switch({ checked, onChange, disabled, label = '定时任务' }) {
        return h('button', { type: 'button', role: 'switch', className: 'pw-switch', 'aria-label': label, 'aria-checked': Boolean(checked), onClick: onChange, disabled,
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: checked ? 'flex-end' : 'flex-start', width: 38, height: 22, padding: 2, border: 0, borderRadius: 999, background: checked ? C.brand : C.borderStrong, cursor: 'pointer', flex: '0 0 auto' } },
        h('span', { className: 'pw-switch-knob', style: { width: 18, height: 18, borderRadius: '50%', background: checked ? C.onBrand : '#fff', boxShadow: '0 1px 2px rgba(0,0,0,.18)' } }))
      }
      function PathList({ rows = [], empty = '暂无配置', onRemove, busy }) {
        if (!rows.length) return h('div', { style: S.empty }, empty)
        return h('div', { style: S.list, className: 'pw-path-list' }, rows.map(row => h('div', { key: row.key || row.path, style: S.pathRow, className: 'pw-path-row' },
          h('div', { style: { ...S.pathField, minWidth: 0 }, className: 'pw-path-field' },
            h('span', { style: S.fieldPath }, row.path),
            row.inactive ? h('span', { style: { fontSize: 12, color: C.dim, flex: '0 0 auto' } }, '未启用') :
            row.readable === false ? h('span', { style: { fontSize: 12, color: C.warn, flex: '0 0 auto' } }, '无法访问') : null),
          row.onRemove || onRemove ? h('button', { type: 'button', style: { ...S.fieldAction, color: C.err }, className: 'pw-path-remove', 'aria-label': '移除 ' + (row.removeLabel || row.path), disabled: busy, onClick: row.onRemove || (() => onRemove(row)) }, '移除') : null)))
      }
      function AddRow({ value, onChange, onAdd, placeholder, busy }) {
        const disabled = busy || !value.trim()
        return h('div', { style: { ...S.pathRow, marginTop: 8 }, className: 'pw-path-row pw-path-add-row' },
          h('div', { style: { ...S.pathField, minWidth: 0 }, className: 'pw-path-field pw-path-add' },
            h('input', { style: S.pathInput, value, placeholder, 'aria-label': placeholder, spellCheck: false, disabled: busy, onChange: event => onChange(event.target.value), onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !disabled) onAdd() } })),
          h('button', { type: 'button', className: 'pw-path-add-button', style: { ...S.fieldAction, color: C.brand }, disabled, onClick: onAdd }, '添加'))
      }
      function Notice({ note }) {
        if (!note) return h('div', { style: S.note, 'aria-hidden': true })
        const color = C[note.tone] || C.dim
        return h('div', { role: 'status', 'aria-live': 'polite', style: S.note }, h('span', { role: note.tone === 'err' ? 'alert' : undefined, style: { color: note.tone === 'err' ? C.text : C.dim, borderLeft: '2px solid ' + color, paddingLeft: 8 } }, note.text))
      }
      return { C, styles: S, css, Section, Record, Switch, PathList, AddRow, Notice }
    }
    // 共享面板组件结束。

    class PanelErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      render() {
        if (!this.state.error) return this.props.children
        return h('div', { style: { padding: 32, maxWidth: 560, margin: '40px auto', fontFamily: 'inherit', color: C.text } },
          h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 8 } }, '报告面板渲染异常'),
          h('div', { style: { fontSize: 12, color: C.dim, marginBottom: 14, wordBreak: 'break-all' } }, String(this.state.error?.message || this.state.error)),
          h('button', {
            type: 'button',
            style: S.ghost,
            onClick: () => this.setState({ error: null }),
          }, '恢复视图'),
        )
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(PanelErrorBoundary, null, h(Workbench))))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 40, label: '报告' }, () => null))
      },
    }
  },
})
