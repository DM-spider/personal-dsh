window.__ModuleLoader__.load({
  id: '@local/plugin-daily-report',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useRef, useState } = React

    const PANEL_KEY = 'daily-report'
    const STATUS_URL = '/report/status'
    const GENERATE_URL = '/report/generate'
    const GENERATE_ALL_URL = '/report/generate-all'
    const CONFIG_URL = '/report/config'
    const REVISE_URL = '/report/revise'
    const ANNOTATIONS_URL = '/report/annotations'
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

    const { C, styles: BASE_STYLES, css: BASE_CSS, Section, Record, Switch, PathList, AddRow, Notice } = createPanelUI(React)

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

    /* --------------------------- 正文渲染 --------------------------- */

    function inline(text) {
      const parts = String(text).split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter((part) => part !== '')
      return parts.map((part, index) => {
        if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
          return h('code', { key: index, style: S.code }, part.slice(1, -1))
        }
        if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
          return h('strong', { key: index, style: { fontWeight: 600 } }, part.slice(2, -2))
        }
        return part
      })
    }

    function Doc(props) {
      const nodes = []
      const lines = String(props.text || '').split(/\r?\n/)
      // 问题与需要的支持用四列表格，这里把连续表行收成一个表格，避免预览成竖线文本。
      let table = null
      const flushTable = (key) => {
        if (!table || table.rows.length === 0) {
          table = null
          return
        }
        const [head, ...body] = table.rows
        nodes.push(
          h(
            'table',
            { key: 'table-' + key, style: S.docTable },
            h('thead', null, h('tr', null, head.map((cell, index) => h('th', { key: index, style: S.docTh }, inline(cell))))),
            body.length > 0
              ? h(
                  'tbody',
                  null,
                  body.map((row, rowIndex) => h(
                    'tr',
                    { key: rowIndex },
                    row.map((cell, index) => h('td', { key: index, style: S.docTd }, inline(cell))),
                  )),
                )
              : null,
          ),
        )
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
        if (/^#\s/.test(line)) nodes.push(h('h2', { key: index, style: S.docH1, 'data-md': 'h1' }, inline(line.slice(2))))
        else if (/^##\s/.test(line)) nodes.push(h('h3', { key: index, style: S.docH2, 'data-md': 'h2' }, inline(line.slice(3))))
        else if (/^###\s/.test(line)) nodes.push(h('h4', { key: index, style: S.docH3, 'data-md': 'h3' }, inline(line.slice(4))))
        else if (/^>\s?/.test(line)) nodes.push(h('div', { key: index, style: S.docQuote }, inline(line.replace(/^>\s?/, ''))))
        else if (/^\s*[-*+•·]\s/.test(line)) {
          const indent = /^\s*/.exec(line)[0].length
          nodes.push(
            h(
              'div',
              { key: index, style: { ...S.docBullet, paddingLeft: indent >= 2 ? 18 : 0 } },
              h('span', { style: S.bullet, 'aria-hidden': true }, '•'),
              h('span', { style: S.docBulletText }, inline(line.replace(/^\s*[-*+•·]\s/, ''))),
            ),
          )
        } else if (/^\s*\d+[.．、)）]\s*/.test(line)) {
          const marker = /^\s*(\d+)/.exec(line)[1]
          nodes.push(
            h(
              'div',
              { key: index, style: { ...S.docBullet, paddingLeft: /^\s{2,}/.test(line) ? 18 : 0 } },
              h('span', { style: S.bulletNumber }, marker + '.'),
              h('span', { style: S.docBulletText }, inline(line.replace(/^\s*\d+[.．、)）]\s*/, ''))),
            ),
          )
        // 段落和标题已有间距，Markdown 空行不再额外叠加占位高度。
        } else if (!line.trim()) return
        else nodes.push(h('p', { key: index, style: S.docP }, inline(line)))
      })
      if (table) flushTable(lines.length)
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

    const ReportDocument = React.memo(Doc)

    /* ---------------------------- 面板 ---------------------------- */

    function Workbench() {
      const initialTarget = useRef(reportWarm ? { ...INITIAL_SELECTION, key: reportWarm.key } : INITIAL_SELECTION)
      const [{ scope, period, key }, setSelection] = useState(initialTarget.current)
      const [status, setStatus] = useState(reportWarm)
      const [busy, setBusy] = useState('')
      const [loading, setLoading] = useState(!reportWarm)
      const [note, setNote] = useState(null)
      const [preview, setPreview] = useState(true)
      const [newSource, setNewSource] = useState('')
      const [newOutput, setNewOutput] = useState('')
      const [newProjectPath, setNewProjectPath] = useState('')
      const [newProjectName, setNewProjectName] = useState('')
      const [cronDraft, setCronDraft] = useState(null)
      const [annotations, setAnnotations] = useState(reportAnnotationsWarm)
      const [showHistory, setShowHistory] = useState(false)
      const [annotationDraft, setAnnotationDraft] = useState(null)
      const [annotationNote, setAnnotationNote] = useState('')
      const [annotationOpen, setAnnotationOpen] = useState(false)
      const [annotationEditing, setAnnotationEditing] = useState(null)
      const [annotationConfirm, setAnnotationConfirm] = useState(null)
      const [annotationBusy, setAnnotationBusy] = useState(false)
      const [annotationError, setAnnotationError] = useState(null)
      const [editError, setEditError] = useState(null)
      const [selectionPop, setSelectionPop] = useState(null)
      const previewRef = useRef(null)
      const railRef = useRef(null)
      const composerRef = useRef(null)
      const projectSectionRef = useRef(null)
      const restoreProjectPathFocus = useRef(false)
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
          if (scopeChanged) {
            setNewProjectPath('')
            setNewProjectName('')
          }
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
            setAnnotationOpen(false)
            setAnnotationEditing(null)
            setAnnotationConfirm(null)
            setAnnotationError(null)
            setEditError(null)
            setSelectionPop(null)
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
        window.setTimeout(() => { hit.style.background = 'transparent' }, 1600)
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
        setAnnotationDraft({ kind: 'inline', quote, blockText, heading: headingOf(anchor, root), sha: status && status.sha, reportId: status && status.reportId })
        setAnnotationNote('')
        setAnnotationError(null)
        setEditError(null)
        setAnnotationOpen(false)
        setAnnotationEditing(null)
        setAnnotationConfirm(null)
      }, [annotationOpen, busy, loading, annotationBusy, status])

      const startOverall = useCallback(() => {
        setAnnotationDraft({ kind: 'overall', quote: '', blockText: '', heading: '', sha: status && status.sha, reportId: status && status.reportId })
        setAnnotationNote('')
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
        setAnnotationError(null)
        setAnnotationOpen(false)
        setSelectionPop(null)
        if (quote && returnToQuote) flashQuote(quote)
      }, [annotationDraft, flashQuote])
      const cancelAnnotation = useCallback(() => closeAnnotation(true), [closeAnnotation])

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
        setEditError(null)
        focusPreview()
      }, [focusPreview])

      const saveAnnotation = useCallback(async () => {
        const draft = annotationDraft
        const note = annotationNote.trim()
        if (!draft || !note || annotationBusy || requested.current !== displayed.current) return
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
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            setAnnotationError((result && result.message) || '批注保存失败，请重试')
            return
          }
          if (result.warning) say('warn', result.warning)
          scrollRailRef.current = draft.kind
          await loadAnnotations()
          if (alive.current && target === requested.current) closeAnnotation(false)
        } finally {
          setAnnotationBusy(false)
        }
      }, [annotationBusy, annotationDraft, annotationNote, closeAnnotation, loadAnnotations, say])

      const saveAnnotationEdit = useCallback(async () => {
        if (!annotationEditing || annotationBusy || requested.current !== displayed.current) return
        const note = annotationEditing.note.trim()
        if (!note) return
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
          }))
          if (!alive.current || target !== requested.current) return
          if (!result || result.ok !== true) {
            setEditError((result && result.message) || '批注修改失败，请重试')
            return
          }
          if (result.warning) say('warn', result.warning)
          setAnnotationEditing(null)
          focusPreview()
          await loadAnnotations()
        } finally {
          setAnnotationBusy(false)
        }
      }, [annotationBusy, annotationEditing, focusPreview, loadAnnotations, say])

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
        if (!preview || !status?.hasReport || Array.isArray(status.annotations)) return
        loadAnnotations()
      }, [preview, loadAnnotations, scope, period, key, status?.hasReport, status?.sha, status?.reportId, status?.annotations])

      useLayoutEffect(() => {
        if (railRef.current) railRef.current.scrollTop = 0
      }, [scope, period, key])

      useLayoutEffect(() => {
        if (annotationOpen || !scrollRailRef.current) return
        const kind = scrollRailRef.current
        scrollRailRef.current = false
        const cards = railRef.current?.querySelector('.pw-rep-pending-' + kind)
        const card = kind === 'overall' ? cards?.firstElementChild : cards?.lastElementChild
        card?.scrollIntoView({ block: 'nearest' })
      }, [annotationOpen, annotations])

      useLayoutEffect(() => {
        if (!annotationOpen) return
        const node = composerRef.current
        node?.querySelector('textarea')?.focus({ preventScroll: true })
        node?.scrollIntoView({ block: 'nearest' })
      }, [annotationOpen])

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

      const generateAll = useCallback(async () => {
        if (operating.current || loading || annotationOpen || annotationEditing || annotationBusy) return
        const target = requested.current
        operating.current = true
        ++loadSequence.current
        reading.current = false
        setBusy('generate-all')
        setNote(null)
        try {
          const result = await callJson(GENERATE_ALL_URL, pointsTo({ key: target.key }))
          if (!alive.current || target !== requested.current) return
          if (!result.ok) {
            const guidance = {
              'no-project': '请先添加项目。',
              'no-output': '请先设置报告保存位置。',
            }[result.error]
            say(guidance ? 'warn' : 'err', guidance ? (result.message || guidance) : failureText(result, '生成失败'), 'projects')
            return
          }
          const results = Array.isArray(result.results) ? result.results : []
          const failed = results.filter(item => !item.ok)
          const detail = failed.map(item => (item.project?.name || item.project?.sourceName || '项目') + '：' + (item.message || item.error || '生成失败')).join('；')
          if (!failed.length) say('ok', '已生成 ' + result.generated + ' 份项目周报', 'projects')
          else if (result.generated) say('warn', '已生成 ' + result.generated + ' 份，' + failed.length + ' 份未生成。' + detail, 'projects')
          else say('err', '项目周报未生成。' + detail, 'projects')
          await load(target)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [annotationBusy, annotationEditing, annotationOpen, load, loading, say])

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
          if (!result.ok) { say('err', result.message || '修改失败，原文和批注已保留'); return }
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
          return Boolean(refreshed)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [load, loading, say])

      const config = status?.config || {}
      const projectReports = config.projectReports || []
      const currentProject = status?.project || null
      const task = scope === 'project'
        ? (config.schedule || { enabled: false, cron: DEFAULT_CRONS.weekly })
        : config.schedules?.[scope]?.[period] || (scope === 'work' && period === 'daily' ? config.schedule : null) || { enabled: false, cron: DEFAULT_CRONS[period] }
      const schedule = scope === 'project'
        ? { ...task, nextRunAt: task.nextRunAt || null }
        : { ...task, nextRunAt: config.schedule?.nextRunAt }
      const cronSelection = scope + ':' + period + (scope === 'project' ? ':' + (currentProject?.path || '') : '')
      const cronInput = cronDraft?.selection === cronSelection ? cronDraft.value : schedule.cron || DEFAULT_CRONS[period]

      useEffect(() => {
        setCronDraft({ selection: cronSelection, value: schedule.cron || DEFAULT_CRONS[period] })
      }, [cronSelection, schedule.cron, scope, period])
      const sources = config.sources || []
      const outputs = config.outputs || []
      const scopeLabel = scope === 'study' ? '学习' : scope === 'project' ? '项目' : '工作'
      const savedProjectRoots = config.projectRoots?.[scope]
      const projectRoots = savedProjectRoots || []
      const hasLegacyProjects = !savedProjectRoots && config.projects?.some(item => item.scope === scope)
      const hasProjects = projectRoots.length > 0 || hasLegacyProjects
      const blocked = Boolean(busy) || loading
      const navigating = Boolean(status) && loading && !busy
      const preservingControls = Boolean(status) && (busy === 'config' || (loading && !busy))
      const projectReady = scope !== 'project' || Boolean(currentProject)
      const generateUnavailable = Boolean(annotationBusy || annotationOpen || annotationEditing || !status
        || (!projectReady) || (period === 'daily' && scope !== 'project' && !hasProjects))
      const primaryMuted = Boolean(busy) || generateUnavailable

      useLayoutEffect(() => {
        if (blocked || !restoreProjectPathFocus.current) return
        restoreProjectPathFocus.current = false
        projectSectionRef.current?.querySelector('input')?.focus({ preventScroll: true })
      }, [blocked])

      const scheduleTarget = scope === 'project'
        ? { scope, period: 'weekly', project: currentProject?.path || '' }
        : { scope, period }

      const toggleSchedule = useCallback(() => {
        patchConfig({ schedule: { ...scheduleTarget, cron: cronInput.trim().replace(/\s+/g, ' '), enabled: !schedule.enabled } }, 'schedule')
      }, [cronInput, patchConfig, schedule.enabled, scheduleTarget])

      const commitCron = useCallback(() => {
        const value = cronInput.trim().replace(/\s+/g, ' ')
        if (value === schedule.cron) return
        patchConfig({ schedule: { ...scheduleTarget, cron: value } }, 'schedule')
      }, [cronInput, patchConfig, schedule.cron, scheduleTarget])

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

      const addProjectPath = async () => {
        const path = newProjectPath.trim()
        if (!path) return
        if (projectRoots.includes(path)) {
          say('warn', '这个目录已添加。', 'projects')
          return
        }
        await patchConfig({ projectRoots: { [scope]: [...projectRoots, path] } }, 'projects', () => {
          if (requested.current.scope !== scope) return
          restoreProjectPathFocus.current = true
          setNewProjectPath(current => current.trim() === path ? '' : current)
        })
      }

      const removeProjectPath = async ({ path }) => {
        await patchConfig({ projectRoots: { [scope]: projectRoots.filter(value => value !== path) } }, 'projects', () => {
          if (requested.current.scope === scope) restoreProjectPathFocus.current = true
        })
      }

      const addProjectReport = async () => {
        const path = newProjectPath.trim()
        if (!path || annotationOpen || annotationEditing || annotationBusy) return
        const name = newProjectName.trim()
        const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        if (projectReports.some(item => item.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === normalized)) {
          say('warn', '这个目录已添加。', 'projects')
          return
        }
        const previous = requested.current
        requested.current = { ...previous, scope: 'project', period: 'weekly', project: path, key: null }
        const list = [...projectReports.map(item => ({ path: item.path, name: item.name })), { path, name }]
        const ok = await patchConfig({ projectReports: list }, 'projects', () => {
          if (requested.current.scope !== 'project') return
          restoreProjectPathFocus.current = true
          setNewProjectPath(current => current.trim() === path ? '' : current)
          setNewProjectName(current => current.trim() === name ? '' : current)
        })
        if (!ok) requested.current = previous
      }

      const removeProjectReport = async ({ path }) => {
        if (annotationOpen || annotationEditing || annotationBusy) return
        const list = projectReports.filter(item => item.path !== path).map(item => ({ path: item.path, name: item.name }))
        const previous = requested.current
        const removingCurrent = previous.project === path
        requested.current = {
          ...previous,
          project: removingCurrent ? (list[0]?.path || '') : previous.project,
          key: removingCurrent ? null : previous.key,
        }
        const ok = await patchConfig({ projectReports: list }, 'projects', () => {
          if (requested.current.scope === 'project') restoreProjectPathFocus.current = true
        })
        if (!ok) requested.current = previous
      }

      const meta = (status && status.meta) || null
      const stats = (meta && meta.stats) || null
      const counts = (meta && meta.counts) || null
      const sourceErrors = meta?.sourceErrors || []
      const unreadableCount = meta?.unreadable?.length || 0
      const incomplete = Boolean(sourceErrors.length || unreadableCount)
      const hasReport = Boolean(status && status.hasReport)
      const pendingAnnotations = annotations.filter(item => item.status !== 'resolved')
      const pendingOverall = pendingAnnotations.filter(item => item.kind === 'overall').reverse()
      const pendingInline = pendingAnnotations.filter(item => item.kind !== 'overall')
      const historyAnnotations = annotations.filter(item => item.status === 'resolved')
      const annotationAddReady = Boolean(status) && !busy && !annotationOpen && !annotationBusy
      const annotationReviseReady = pendingAnnotations.length > 0 && !busy && !annotationOpen && !annotationEditing && !annotationBusy
      const renderAnnotation = (item) => {
        const editing = annotationEditing && annotationEditing.id === item.id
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
        return h('div', { key: item.id, style: S.annotationItem, className: 'pw-rep-note' },
          h('div', { style: S.annotationMeta },
            h('span', { style: { color: C.text } }, item.kind === 'overall' ? '整篇批注' : '原文批注'),
            h('span', { style: { ...S.annotationTag, marginLeft: 'auto' } }, item.status === 'resolved' ? '已用于修改' : '待修改'),
          ),
          item.kind === 'overall' ? null : h('button', { type: 'button', style: S.annotationQuote, onClick: () => flashQuote(item.quote) }, item.quote),
          editing ? h('div', null,
            h('textarea', {
              style: S.annotationInput, rows: 3, value: annotationEditing.note,
              'aria-label': '修改批注', maxLength: ANNOTATION_NOTE_LIMIT, autoFocus: true,
              onChange: event => { setEditError(null); setAnnotationEditing({ id: item.id, note: event.target.value }) },
              onKeyDown: event => noteKeyDown(event, Boolean(annotationEditing.note.trim()), saveAnnotationEdit, cancelEdit),
            }),
            editError ? h('div', { role: 'alert', style: S.annotationError }, editError) : null,
          ) : h('div', { style: S.annotationNote }, item.note),
          h('div', { style: S.annotationFooter },
            h('span', { style: S.annotationHint }, stampOf(item.createdAt)),
            h('div', { className: 'pw-rep-note-actions' },
              editing ? [
                button('取消', cancelEdit, S.annotationAction, { key: 'cancel' }),
                button(annotationBusy ? '保存中…' : '保存修改', saveAnnotationEdit, S.annotationSave, { key: 'save', disabled: operationDisabled || !annotationEditing.note.trim() }),
              ] : annotationConfirm === item.id ? [
                h('span', { key: 'question', style: S.annotationHint }, '删除这条批注？'),
                button('取消', () => setAnnotationConfirm(null), S.annotationAction, { key: 'cancel' }),
                button('确认删除', () => removeAnnotation(item), S.annotationDelete, { key: 'delete' }),
              ] : [
                button('编辑', () => { setEditError(null); setAnnotationEditing({ id: item.id, note: item.note }); setAnnotationConfirm(null) }, S.annotationAction, { key: 'edit' }),
                item.status === 'resolved' ? button('重新处理', () => reopenAnnotation(item), S.annotationAction, { key: 'reopen' }) : null,
                button('删除', () => removeAnnotation(item), S.annotationAction, { key: 'delete' }),
              ],
            ),
          ),
        )
      }

      const composer = annotationOpen && annotationDraft
        ? h('div', { style: S.annotationComposer, ref: composerRef },
            annotationDraft.kind === 'inline'
              ? h('div', { style: S.annotationComposerQuote }, annotationDraft.quote)
              : null,
            h('textarea', {
              style: S.annotationInput,
              rows: 2,
              value: annotationNote,
              'aria-label': annotationDraft.kind === 'overall' ? '整篇批注内容' : '批注内容',
              placeholder: '写下批注',
              maxLength: ANNOTATION_NOTE_LIMIT,
              onChange: (event) => { setAnnotationError(null); setAnnotationNote(event.target.value) },
              onKeyDown: (event) => noteKeyDown(event, Boolean(annotationNote.trim()), saveAnnotation, cancelAnnotation),
            }),
            annotationError ? h('div', { role: 'alert', style: S.annotationError }, annotationError) : null,
            h('div', { style: S.annotationActions },
              h('button', { type: 'button', style: S.annotationAction, onClick: cancelAnnotation }, '取消'),
              h('button', { type: 'button', style: S.annotationSave, className: 'pw-rep-note-save', disabled: loading || annotationBusy || !annotationNote.trim(), onClick: saveAnnotation }, annotationBusy ? '保存中…' : '保存'),
            ),
          )
        : null

      const periodLabel = (PERIODS.find((item) => item.key === period) || PERIODS[0]).label

      const short = (status && status.shortLabel) || { text: periodLabel, weekday: null }
      const rangeText = short.text

      return h(
        'div',
        { style: S.root, className: 'pw-panel pw-rep', 'data-preserve-controls': preservingControls ? '1' : undefined },
        h('style', null, BASE_CSS + [
              '.pw-rep-scope{border:0;background:transparent;color:' + C.dim + ';padding:0 22px;height:28px;border-radius:7px;font:inherit;font-size:13px;cursor:pointer}',
              '.pw-rep-scope[data-on="1"]{background:' + C.base + ';color:' + C.text + ';font-weight:500;box-shadow:0 1px 4px rgba(0,0,0,.10)}',
              '.pw-rep-scope:hover{color:' + C.text + '}',
              '.pw-rep-tab{border:none;background:transparent;color:' + C.dim + ';border-radius:6px;padding:0 10px;height:28px;font-size:12px;cursor:pointer;font-family:inherit;transition:background 120ms ease,color 120ms ease}',
              '.pw-rep-tab:hover{background:' + C.layer2 + '}',
              '.pw-rep-tab[data-on="1"]{background:' + C.base + ';color:' + C.text + ';box-shadow:0 1px 2px rgba(0,0,0,0.08)}',
              '.pw-rep-project-tab{display:inline-flex;align-items:center;gap:5px;max-width:220px;overflow:hidden;white-space:nowrap}',
              '.pw-rep-project-tab[data-on="1"]{background:' + C.brand + ';color:' + C.onBrand + ';box-shadow:none}',
              '.pw-rep-project-tab[data-on="1"]:hover{background:' + C.brand + ';color:' + C.onBrand + '}',
              '.pw-rep-period-static{display:inline-flex;align-items:center;justify-content:center;cursor:default;pointer-events:none}',
              '.pw-rep-link{border:none;background:transparent;color:' + C.brand + ';font-size:13px;cursor:pointer;padding:0;font-family:inherit;line-height:22px;display:inline-flex;align-items:center;min-height:24px}',
              '.pw-rep-link:hover{text-decoration:underline;text-underline-offset:3px}',
              '.pw-rep-link[disabled]{color:' + C.faint + ';cursor:default}',
              '.pw-rep-link[disabled]:hover{color:' + C.faint + '}',
              '.pw-rep-nav{border:none;background:transparent;color:' + C.dim + ';width:28px;height:34px;line-height:1;font-size:14px;cursor:pointer;padding:0;border-radius:6px;font-family:inherit;display:inline-flex;align-items:center;justify-content:center}',
              '.pw-rep-nav:hover:not(:disabled){background:' + C.layer2 + ';color:' + C.text + '}',
              '.pw-rep-nav[disabled]{color:' + C.dim + ';opacity:.45;cursor:default;background:transparent}',
              '.pw-rep-body{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:16px;min-width:0;margin-top:10px;padding-top:16px;border-top:1px solid ' + C.border + '}',
              '.pw-rep-preview-wrap{position:relative;min-width:0}',
              '.pw-rep-comment-pop{position:absolute;z-index:3;height:26px;padding:0 10px;border:1px solid ' + C.border + ';border-radius:6px;background:' + C.base + ';color:' + C.text + ';font-size:12px;font-family:inherit;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,0.12)}',
              '.pw-rep-comment-pop:hover{border-color:' + C.borderStrong + '}',
              '.pw-rep-note-actions{display:flex;flex-wrap:wrap;gap:8px}',
              '.pw-rep-project-paths .pw-path-remove:not(:disabled){opacity:1;pointer-events:auto}',
              '.pw-rep[data-preserve-controls="1"] :is(.pw-rep-project-paths .pw-path-remove,button[data-keep-tone="1"]:disabled,.pw-path-add-row:has(input:not(:placeholder-shown)) .pw-path-add-button:disabled){opacity:1}',
              '.pw-rep[data-preserve-controls="1"] .pw-path-row:is(:hover,:focus-within) .pw-path-remove:disabled{opacity:1}',
              '.pw-rep[data-preserve-controls="1"] .pw-rep-nav[data-keep-tone="1"]:disabled{opacity:1}',
              '.pw-rep[data-preserve-controls="1"] .pw-rep-link[data-keep-tone="1"]:disabled{color:' + C.brand + '}',
              '.pw-rep[data-preserve-controls="1"] .pw-switch:disabled{opacity:1}',
              '.pw-rep-rail{contain:size;min-width:0;min-height:0;overflow-y:auto;scrollbar-gutter:stable;border-left:1px solid ' + C.border + ';padding:0 8px 12px 16px;background:' + C.base + '}',
              '.pw-rep-rail[data-empty="1"]{contain:none;overflow:visible;scrollbar-gutter:auto;max-height:none}',
              '@container (max-width:840px){.pw-rep-body{grid-template-columns:minmax(0,1fr)}.pw-rep-rail{contain:none;max-height:min(28rem,60vh);border-left:0;padding-left:0;border-top:1px solid ' + C.border + ';padding-top:12px}}',
              '.pw-rep-ghost{border:1px solid ' + C.borderStrong + ';background:' + C.base + ';color:' + C.text + ';border-radius:8px;height:32px;padding:0 14px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap}',
              '.pw-rep-ghost:hover{background:' + C.layer1 + '}',
              '@container (max-width:600px){.pw-rep-back{order:2;margin-right:0!important;margin-left:8px}}',
              '.pw-rep-annotations textarea:focus{outline:none;border-color:' + C.borderStrong + ';box-shadow:0 0 0 3px ' + C.layer1 + '}',
        ].join('\n')),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '报告'),
              h('button', { type: 'button', style: primaryMuted ? S.primaryDisabled : S.primary, title: scope === 'project' ? '生成当前项目周报' : undefined, disabled: blocked || generateUnavailable, 'data-keep-tone': primaryMuted ? undefined : '1', onClick: generate }, busy === 'generate' ? '生成中…' : '立即生成')),
          ),
          h('div', { style: S.toolbar, className: 'pw-report-toolbar', 'aria-busy': loading },
            h('div', { style: S.filters },
              h('div', { style: S.scopeTabs, role: 'group', 'aria-label': '报告空间' }, SCOPES.map((item) =>
                h('button', { key: item.key, type: 'button', className: 'pw-rep-scope', 'data-on': item.key === scope ? '1' : '0', 'aria-pressed': item.key === scope, onClick: () => switchScope(item.key) }, item.label),
              )),
              scope === 'project'
                ? h('div', { style: S.tabs, role: 'group', 'aria-label': '报告周期' },
                    h('span', { className: 'pw-rep-tab pw-rep-period-static', 'data-on': '1', 'aria-current': 'true' }, '周报'))
                : h('div', { style: S.tabs, role: 'group', 'aria-label': '报告周期' }, PERIODS.map((item) =>
                    h('button', { key: item.key, type: 'button', className: 'pw-rep-tab', 'data-on': item.key === period ? '1' : '0', 'aria-pressed': item.key === period, onClick: () => switchPeriod(item.key) }, item.label),
                  )),
              scope === 'project' && projectReports.length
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
            note && !note.area && note.tone === 'err'
              ? h('div', { style: S.alert, className: 'pw-rep-alert' },
                  h('span', { role: 'alert', style: S.alertText }, note.text),
                  h('button', { type: 'button', className: 'pw-rep-alert-close', style: S.alertClose, 'aria-label': '关闭提示', onClick: () => setNote(null) }, '×'))
              : null,

            h(Record, {
              title: scope === 'project'
                ? '项目周报' + (currentProject ? ' · ' + currentProject.name : '')
                : scopeLabel + periodLabel,
              time: hasReport ? when(status.drafts?.[0]?.at) : null,
              status: hasReport ? (incomplete ? '数据不完整' : '已生成') : null,
              tone: incomplete ? 'warn' : null,
              empty: status
                ? (scope === 'project' && !projectReports.length ? '尚未添加项目' : '本期尚未生成')
                : '读取中…',
              action: hasReport
                ? h('button', { type: 'button', className: 'pw-rep-ghost', 'aria-expanded': preview, 'aria-controls': preview ? 'report-preview' : undefined, onClick: () => setPreview(!preview) }, preview ? '收起' : '预览')
                : null,
              stats: hasReport ? (scope === 'project' ? [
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
              ]) : [],
              body: [
                incomplete ? h('div', { role: 'alert', style: S.issues },
                  '数据可能不完整：', [
                    ...sourceErrors.map(item => item.message || item.error || '来源读取失败'),
                    unreadableCount ? '有 ' + unreadableCount + ' 条会话或档案读取失败' : null,
                  ].filter(Boolean).join('；')) : null,
                hasReport
                  ? h(
                      'div',
                      { style: S.fileRow, className: 'pw-report-file' },
                      h('span', { style: S.filePath, }, status.filePath),
                    )
                  : null,
                preview && hasReport && status.text
                  ? h('div', { className: 'pw-rep-body' },
                      h('div', { className: 'pw-rep-preview-wrap' },
                        h('div', {
                          style: S.preview,
                          className: 'pw-rep-preview',
                          id: 'report-preview',
                          tabIndex: -1,
                          ref: previewRef,
                          onKeyUp: captureSelection,
                          onScroll: () => setSelectionPop(null),
                        }, h(ReportDocument, { text: status.text })),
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
                        h('div', { style: S.annotationsHead },
                          h('span', null, '批注'),
                          annotations.length > 0 ? h('span', { style: S.annotationCount }, annotations.length) : null,
                          h('button', {
                            type: 'button',
                            className: 'pw-rep-ghost',
                            style: S.annotationAdd,
                            ref: addButtonRef,
                            disabled: Boolean(busy || loading || annotationOpen || annotationBusy),
                            'data-keep-tone': navigating && annotationAddReady ? '1' : undefined,
                            onClick: startOverall,
                          }, h('span', { 'aria-hidden': true }, '＋'), '整篇批注'),
                        ),
                        annotationDraft?.kind === 'overall' ? composer : null,
                        pendingOverall.length ? h('div', { style: S.annotationList, className: 'pw-rep-pending-overall' }, pendingOverall.map(renderAnnotation)) : null,
                        !pendingAnnotations.length && !annotationOpen ? h('div', { style: S.annotationEmpty },
                              h('div', null, annotations.length ? '暂无待修改批注' : '还没有批注'),
                              !annotations.length ? h('div', { style: S.annotationEmptyHint }, '选中正文可添加原文批注') : null,
                            ) : null,
                        pendingInline.length ? h('div', { style: S.annotationList, className: 'pw-rep-pending-inline' }, pendingInline.map(renderAnnotation)) : null,
                        annotationDraft?.kind === 'inline' ? composer : null,
                        annotations.length || annotationOpen ? h('button', {
                          type: 'button', style: S.annotationRevise,
                          disabled: Boolean(busy || loading || annotationBusy || annotationOpen || annotationEditing || !pendingAnnotations.length),
                          'data-keep-tone': navigating && annotationReviseReady ? '1' : undefined,
                          onClick: revise,
                        }, busy === 'revise' ? '修改中…' : pendingAnnotations.length ? '按 ' + pendingAnnotations.length + ' 条批注修改报告' : '按批注修改报告') : null,
                        historyAnnotations.length ? h('div', { style: { marginTop: 16, paddingTop: 12, borderTop: '1px solid ' + C.border } },
                          h('button', {
                            type: 'button', className: 'pw-rep-link', style: { width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
                            'aria-expanded': showHistory,
                            onClick: () => setShowHistory(value => !value),
                          }, h('span', null, '已用于修改的批注 · ' + historyAnnotations.length), h('span', null, showHistory ? '收起' : '展开')),
                          showHistory ? h('div', { style: S.annotationList }, historyAnnotations.map(renderAnnotation)) : null,
                        ) : null,
                      ),
                    )
                  : null,
              ],
            }),

            scope === 'project'
              ? h(Section, {
                  title: '项目',
                  desc: '填写项目目录；项目名称用于周报标题',
                  tools: projectReports.length > 1
                    ? [h('button', {
                        key: 'generate-all',
                        type: 'button',
                        style: S.ghost,
                        disabled: blocked || annotationOpen || annotationEditing || annotationBusy || busy === 'generate-all',
                        onClick: generateAll,
                      }, busy === 'generate-all' ? '生成中…' : '生成本周全部')]
                    : null,
                  body: h('div', { className: 'pw-rep-project-paths', ref: projectSectionRef },
                    projectReports.length
                      ? h('div', { style: S.list, className: 'pw-path-list' }, projectReports.map(item => {
                          const selected = item.path === currentProject?.path
                          return h('div', { key: item.path, style: { ...S.pathRow, minHeight: 56 }, className: 'pw-path-row', 'data-current': selected ? '1' : undefined },
                            h('div', { style: { ...S.pathField, flexDirection: 'column', alignItems: 'stretch', gap: 2, padding: '7px 10px 7px 12px', boxShadow: selected ? 'inset 2px 0 0 ' + C.brand : undefined }, className: 'pw-path-field' },
                              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
                                h('span', { style: { fontSize: 13, fontWeight: 550, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
                                h('span', { style: { fontSize: 11, color: item.hasReport ? C.ok : C.dim, flex: '0 0 auto' } }, item.hasReport ? '已生成' : '未生成'),
                                item.readable === false ? h('span', { style: { fontSize: 11, color: C.warn, flex: '0 0 auto' } }, '无法访问') : null,
                              ),
                              h('span', { style: { ...S.fieldPath, fontSize: 11, lineHeight: '18px' }, title: item.path }, item.path),
                            ),
                            h('button', {
                              type: 'button',
                              style: { ...S.fieldAction, color: C.err },
                              className: 'pw-path-remove',
                              'aria-label': '移除 ' + item.name,
                              disabled: blocked || annotationOpen || annotationEditing || annotationBusy,
                              onClick: () => removeProjectReport(item),
                            }, '移除'),
                          )
                        }))
                      : null,
                    h('div', { style: { ...S.pathRow, marginTop: 8 }, className: 'pw-path-row pw-path-add-row' },
                      h('div', { style: { ...S.pathField, flexWrap: 'wrap', gap: 8, minWidth: 0 }, className: 'pw-path-field pw-path-add' },
                        h('input', {
                          style: { ...S.pathInput, flex: '1 1 220px' },
                          value: newProjectPath,
                          placeholder: '填写项目目录路径',
                          'aria-label': '填写项目目录路径',
                          spellCheck: false,
                          disabled: blocked || annotationOpen || annotationEditing || annotationBusy,
                          onChange: event => setNewProjectPath(event.target.value),
                          onKeyDown: event => {
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !blocked && newProjectPath.trim()) addProjectReport()
                          },
                        }),
                        h('input', {
                          style: { ...S.pathInput, flex: '0 1 260px', minWidth: 140, borderLeft: '1px solid ' + C.border, paddingLeft: 10 },
                          value: newProjectName,
                          placeholder: '项目名称（可选）',
                          'aria-label': '项目名称',
                          maxLength: 80,
                          spellCheck: false,
                          disabled: blocked || annotationOpen || annotationEditing || annotationBusy,
                          onChange: event => setNewProjectName(event.target.value),
                          onKeyDown: event => {
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !blocked && newProjectPath.trim()) addProjectReport()
                          },
                        }),
                      ),
                      h('button', {
                        type: 'button',
                        className: 'pw-path-add-button',
                        style: { ...S.fieldAction, color: C.brand },
                        disabled: blocked || annotationOpen || annotationEditing || annotationBusy || !status || !newProjectPath.trim(),
                        onClick: addProjectReport,
                      }, '添加'),
                    ),
                    note?.area === 'projects' ? h(Notice, { note }) : null,
                  ),
                })
              : h(Section, {
                  title: scopeLabel + '项目',
                  desc: '填写纳入当前日报的本机项目目录或同步库内的项目目录',
                  body: h('div', { className: 'pw-rep-project-paths', ref: projectSectionRef },
                    h(PathList, {
                      rows: projectRoots.map(path => ({ path, readable: !config.unreadableProjectPaths?.includes(path) })),
                      empty: !status ? '正在读取路径' : hasLegacyProjects
                        ? '当前沿用已有项目配置，添加路径后会自动归类'
                        : '尚未添加路径',
                      onRemove: removeProjectPath, busy: blocked,
                    }),
                    h(AddRow, {
                      value: newProjectPath, onChange: setNewProjectPath,
                      onAdd: addProjectPath, placeholder: '填写项目目录路径', busy: blocked || !status,
                    }),
                    note?.area === 'projects' ? h(Notice, { note }) : null,
                  ),
                }),

            scope !== 'project' || currentProject
              ? h(Section, {
                  title: '定时任务',
                  meta: schedule.enabled && schedule.nextRunAt
                    ? '下次运行：' + when(schedule.nextRunAt)
                    : null,
                  body: note?.area === 'schedule' ? h(Notice, { note }) : null,
                  tools: [
                    h('input', {
                      key: 'cron',
                      type: 'text',
                      style: S.cron,
                      value: cronInput,
                      placeholder: DEFAULT_CRONS[period],
                      spellCheck: false,
                      disabled: blocked,
                      onChange: (event) => setCronDraft({ selection: cronSelection, value: event.target.value }),
                      onBlur: (event) => {
                        if (event.relatedTarget?.getAttribute('role') !== 'switch') commitCron()
                      },
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                      },
                      'aria-label': 'cron 表达式',
                    }),
                    h(Switch, { key: 'switch', checked: schedule.enabled, disabled: blocked, onChange: toggleSchedule }),
                  ],
                })
              : null,

            h('details', { style: S.settings },
              h('summary', { style: S.settingsSummary }, '来源与存储设置'),
              h(Section, {
                title: '会话来源',
                desc: '添加本机会话目录、数据库文件或 Git 同步库',
                body: h(
                  'div',
                  null,
                  h(PathList, {
                    busy: blocked,
                    rows: sources.map((item) => ({
                      key: item.id,
                      path: item.builtin ? 'dsh 会话记录' : item.path,
                      readable: item.readable,
                      inactive: item.enabled === false,
                      onRemove: () => removeSource(item),
                    })),
                    empty: '尚未添加会话来源',
                  }),
                  h(AddRow, {
                    value: newSource,
                    placeholder: '填写会话目录、数据库文件或同步库路径',
                    busy: blocked,
                    onChange: setNewSource,
                    onAdd: addSource,
                  }),
                  sources.some((item) => item.kind === 'dsh')
                    ? null
                    : h(
                        'div',
                        { style: { marginTop: 8 } },
                        h('button', { type: 'button', className: 'pw-rep-link', disabled: blocked, onClick: addDshSource }, '添加 dsh 会话来源'),
                      ),
                  note?.area === 'sources' ? h(Notice, { note }) : null,
                ),
              }),

              h(Section, {
                title: '保存根目录',
                desc: '分别保存到 work / study / projects；首个目录为主要位置',
                body: h(
                  'div',
                  null,
                  h(PathList, {
                    busy: blocked,
                  rows: outputs.map((item) => ({
                      key: item.path,
                      path: item.path,
                      readable: item.readable,
                      onRemove: () => removeOutput(item),
                    })),
                    empty: '尚未设置共用保存根目录',
                  }),
                  h(AddRow, {
                    value: newOutput,
                    placeholder: '输入报告输出文件夹绝对路径',
                    busy: blocked,
                    onChange: setNewOutput,
                    onAdd: addOutput,
                  }),
                  note?.area === 'outputs' ? h(Notice, { note }) : null,
                ),
              }),
            ),
          ),
          note && !note.area && note.tone !== 'err' ? h(Notice, { note }) : null,
        ),
      )
    }

    const annotationAction = { ...BASE_STYLES.fieldAction, width: 'auto', height: 28, padding: '0 10px', whiteSpace: 'nowrap' }
    const S = {
      ...BASE_STYLES,
      content: { display: 'block' },
      screenReaderStatus: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
      scopeTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 8, background: C.layer2 },
      toolbar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '0 0 20px' },
      filters: { display: 'inline-flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', minWidth: 0 },
      tabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2 },
      projectTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2, maxWidth: '100%', flexWrap: 'wrap' },
      navGroup: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      dateText: { fontSize: 14, fontWeight: 500, color: C.text, letterSpacing: '-0.01em' },
      weekday: { fontSize: 12, color: C.dim },
      fileRow: { display: 'flex', alignItems: 'center', gap: '4px 16px', flexWrap: 'wrap' },
      filePath: { flex: '1 1 220px', minWidth: 0, fontSize: 12, color: C.dim, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 20 + 'px' },
      preview: { borderRadius: 10, background: C.base, padding: '0 8px 12px 0' },
      alert: { display: 'flex', alignItems: 'flex-start', gap: 12, padding: '12px 16px', marginBottom: 16, border: '1px solid ' + C.border, borderLeft: '3px solid ' + C.err, borderRadius: 10, background: C.base, color: C.text, fontSize: 13, lineHeight: 1.7 },
      alertText: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
      alertClose: { border: 'none', background: 'transparent', color: C.dim, fontSize: 16, lineHeight: 1, padding: '2px 4px', cursor: 'pointer', fontFamily: 'inherit' },
      annotationsHead: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: C.dim, marginBottom: 10 },
      annotationCount: { fontSize: 11, color: C.text, background: C.layer2, borderRadius: 999, padding: '1px 7px', lineHeight: '18px' },
      annotationComposer: { display: 'grid', gap: 6, padding: '8px 10px', borderRadius: 10, background: C.base, border: '1px solid ' + C.border, marginTop: 8 },
      annotationComposerQuote: { paddingLeft: 8, borderLeft: '2px solid ' + C.borderStrong, fontSize: 12, color: C.dim, lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' },
      annotationInput: { display: 'block', width: '100%', border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '6px 8px', fontSize: 13, fontFamily: 'inherit', lineHeight: 1.5, boxSizing: 'border-box', resize: 'vertical' },
      annotationActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, justifyContent: 'flex-end' },
      annotationAction,
      annotationSave: { ...annotationAction, color: C.brand },
      annotationFooter: { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginTop: 4 },
      annotationDelete: { flexShrink: 0, whiteSpace: 'nowrap', border: '1px solid ' + C.err, borderRadius: 7, background: C.base, color: C.err, fontSize: 12, padding: '0 10px', height: 28, cursor: 'pointer', fontFamily: 'inherit' },
      annotationHint: { fontSize: 11, color: C.dim, marginRight: 'auto' },
      annotationEmpty: { padding: '16px 8px', textAlign: 'center', fontSize: 12, color: C.dim, lineHeight: 1.8 },
      annotationEmptyHint: { fontSize: 11, color: C.dim, marginTop: 4 },
      annotationList: { display: 'grid', gap: 8, marginTop: 4 },
      annotationItem: { padding: '10px 12px', borderRadius: 10, border: '1px solid ' + C.border, background: C.base, display: 'grid', gap: 8 },
      annotationQuote: { width: '100%', border: 'none', background: 'transparent', padding: 0, textAlign: 'left', fontFamily: 'inherit', fontSize: 12, color: C.dim, lineHeight: 1.7, cursor: 'pointer', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' },
      annotationNote: { fontSize: 13, color: C.text, lineHeight: 1.7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      annotationMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 11, color: C.dim },
      annotationError: { fontSize: 12, color: C.text, lineHeight: 1.6, marginTop: 6, borderLeft: '2px solid ' + C.err, paddingLeft: 8 },
      annotationTag: { fontSize: 11, color: C.text, background: C.layer2, borderRadius: 999, padding: '1px 6px', lineHeight: '16px' },
      annotationAdd: { marginLeft: 'auto', height: 28, padding: '0 10px', border: '1px solid ' + C.border, borderRadius: 7, background: C.base, color: C.text, fontSize: 12, lineHeight: 1, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 },
      annotationRevise: { ...BASE_STYLES.primary, marginTop: 12, width: '100%', minWidth: 0, minHeight: 34, height: 'auto', padding: '6px 10px', whiteSpace: 'normal' },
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

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 40, label: '报告' }, () => null))
      },
    }
  },
})
