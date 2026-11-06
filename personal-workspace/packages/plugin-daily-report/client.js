window.__ModuleLoader__.load({
  id: '@local/plugin-daily-report',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PANEL_KEY = 'daily-report'
    const STATUS_URL = '/report/status'
    const GENERATE_URL = '/report/generate'
    const CONFIG_URL = '/report/config'

    const PERIODS = [
      { key: 'daily', label: '日报' },
      { key: 'weekly', label: '周报' },
      { key: 'monthly', label: '月报' },
    ]
    const DEFAULT_CRONS = { daily: '30 19 * * *', weekly: '0 1 * * 1', monthly: '0 1 1 * *' }

    const SOURCE_LABEL = { dsh: 'dsh', codex: 'Codex', claude: 'Claude', workbuddy: 'WorkBuddy', sync: '同步会话仓库' }

    const SCOPES = [
      { key: 'work', label: '工作' },
      { key: 'study', label: '学习' },
    ]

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
      String(props.text || '').split(/\r?\n/).forEach((line, index) => {
        if (/^#\s/.test(line)) nodes.push(h('div', { key: index, style: S.docH1 }, inline(line.slice(2))))
        else if (/^##\s/.test(line)) nodes.push(h('div', { key: index, style: S.docH2 }, inline(line.slice(3))))
        else if (/^###\s/.test(line)) nodes.push(h('div', { key: index, style: S.docH3 }, inline(line.slice(4))))
        else if (/^>\s?/.test(line)) nodes.push(h('div', { key: index, style: S.docQuote }, inline(line.replace(/^>\s?/, ''))))
        else if (/^\s*[-*+•·]\s/.test(line)) {
          const indent = /^\s*/.exec(line)[0].length
          nodes.push(
            h(
              'div',
              { key: index, style: { ...S.docBullet, paddingLeft: indent >= 2 ? 18 : 0 } },
              h('span', { style: S.bullet }, '•'),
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
        } else if (!line.trim()) nodes.push(h('div', { key: index, style: { height: 6 } }))
        else nodes.push(h('p', { key: index, style: S.docP }, inline(line)))
      })
      return h('div', { style: S.doc }, nodes)
    }

    /* ---------------------------- 面板 ---------------------------- */

    function Workbench() {
      const [{ scope, period, key }, setSelection] = useState({ scope: 'work', period: 'daily', key: null })
      const [status, setStatus] = useState(null)
      const [sharedConfig, setSharedConfig] = useState(null)
      const [busy, setBusy] = useState('')
      const [loading, setLoading] = useState(true)
      const [note, setNote] = useState(null)
      const [preview, setPreview] = useState(false)
      const [newSource, setNewSource] = useState('')
      const [newOutput, setNewOutput] = useState('')
      const [newProject, setNewProject] = useState('')
      const [newProjectName, setNewProjectName] = useState('')
      const [newProjectKeywords, setNewProjectKeywords] = useState('')
      const [cronDraft, setCronDraft] = useState(null)
      const alive = useRef(true)
      const requested = useRef({ scope: 'work', period: 'daily', key: null })
      const displayed = useRef(requested.current)
      const reading = useRef(false)
      const operating = useRef(false)
      const loadSequence = useRef(0)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const say = useCallback((tone, text) => setNote({ tone, text }), [])

      useEffect(() => {
        if (!note || note.tone !== 'ok') return
        const timer = window.setTimeout(() => setNote((current) => current === note ? null : current), 4000)
        return () => window.clearTimeout(timer)
      }, [note])

      const load = useCallback(async (target = requested.current, navigate = false) => {
        if (target !== requested.current) return null
        const sequence = ++loadSequence.current
        reading.current = true
        if (navigate) setLoading(true)
        try {
          const query = new URLSearchParams({ scope: target.scope, period: target.period })
          if (target.key) query.set('key', target.key)
          const result = await callJson(STATUS_URL + '?' + query.toString())
          if (!alive.current || target !== requested.current || sequence !== loadSequence.current) return null
          if (!result.ok) {
            requested.current = displayed.current
            say('err', '读取失败：' + (result.error || ''))
            return null
          }
          const next = { ...target, key: result.key }
          requested.current = next
          const changed = next.scope !== displayed.current.scope || next.period !== displayed.current.period || next.key !== displayed.current.key
          displayed.current = next
          // Commit the selection and its data together; keep the current view while fetching.
          setSelection(next)
          setStatus(result)
          setSharedConfig(result.config)
          if (changed) setPreview(false)
          return result
        } finally {
          if (alive.current && sequence === loadSequence.current) {
            reading.current = false
            setLoading(false)
          }
        }
      }, [say])

      useEffect(() => {
        load(requested.current, true)
      }, [load])

      useEffect(() => {
        const timer = window.setInterval(() => {
          if (!reading.current && !operating.current) load()
        }, 30_000)
        return () => window.clearInterval(timer)
      }, [load])

      const navigate = useCallback((target) => {
        requested.current = target
        setNote(null)
        load(target, true)
      }, [load])

      const switchPeriod = useCallback((next) => {
        const current = requested.current
        if (next === current.period) return
        navigate({ ...current, period: next, key: null })
      }, [navigate])

      const switchScope = useCallback((next) => {
        const current = requested.current
        if (next === current.scope) return
        setNewProject('')
        navigate({ ...current, scope: next, key: null })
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
        say('info', '正在汇总记录并生成报告…')
        try {
          const result = await callJson(GENERATE_URL, pointsTo({ scope, period, key }))
          if (!alive.current || target !== requested.current) return
          if (!result.ok) {
            const guidance = {
              'no-project': '请先添加当前类型的项目文件夹，再生成日报。',
              'no-daily': '本期暂无可汇总的日报，请先生成日报。',
              'no-output': '请先设置报告保存位置。',
              'no-source': '请先添加会话来源。',
            }[result.error]
            say(guidance ? 'warn' : 'err', guidance ? (result.message || guidance) : '生成失败：' + (result.error || '') + (result.message ? ' ' + result.message : ''))
            return
          }
          const stats = (result.meta && result.meta.stats) || {}
          say('ok', '已生成：会话 ' + (stats.sessions || 0) + ' · 报错 ' + (stats.errors || 0) + '（' + elapsed(result.meta && result.meta.durationMs) + '）')
          await load(target)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [key, load, loading, period, say, scope])

      const patchConfig = useCallback(async (patch, message) => {
        if (operating.current || loading) return false
        operating.current = true
        ++loadSequence.current
        reading.current = false
        setBusy('config')
        try {
          const result = await callJson(CONFIG_URL, pointsTo(patch))
          if (!alive.current) return false
          if (!result.ok) {
            say('err', result.error === 'bad-cron' ? (result.message || 'cron 表达式不合法') : '设置失败：' + (result.error || ''))
            return false
          }
          const refreshed = await load()
          if (refreshed && message) say('ok', message)
          return Boolean(refreshed)
        } finally {
          operating.current = false
          if (alive.current) setBusy('')
        }
      }, [load, loading, say])

      const config = sharedConfig || { sources: [], outputs: [], projects: [], reportProjects: [], schedule: { enabled: false, cron: '30 19 * * *' } }
      const task = config.schedules?.[scope]?.[period] || (scope === 'work' && period === 'daily' ? config.schedule : null) || { enabled: false, cron: DEFAULT_CRONS[period] }
      const schedule = { ...task, nextRunAt: status?.scope === scope && status?.period === period ? status.config.schedule.nextRunAt : null }
      const cronSelection = scope + ':' + period
      const cronInput = cronDraft?.selection === cronSelection ? cronDraft.value : schedule.cron || DEFAULT_CRONS[period]

      useEffect(() => {
        setCronDraft({ selection: scope + ':' + period, value: schedule.cron || DEFAULT_CRONS[period] })
      }, [schedule.cron, scope, period])
      const sources = config.sources || []
      const outputs = config.outputs || []
      const projects = config.projects || []
      const reportProjects = config.reportProjects || []
      const scopeLabel = scope === 'study' ? '学习' : '工作'
      const scopedProjects = projects.filter((item) => item.scope === scope)

      const toggleSchedule = useCallback(() => {
        patchConfig({ schedule: { scope, period, cron: cronInput.trim().replace(/\s+/g, ' '), enabled: !schedule.enabled } }, schedule.enabled ? '已关闭定时生成' : '已开启定时生成')
      }, [cronInput, patchConfig, period, schedule.enabled, scope])

      const commitCron = useCallback(() => {
        const value = cronInput.trim().replace(/\s+/g, ' ')
        if (value === schedule.cron) return
        patchConfig({ schedule: { scope, period, cron: value } }, '已更新定时表达式')
      }, [cronInput, patchConfig, period, schedule.cron, scope])

      const addSource = useCallback(async () => {
        const path = newSource.trim()
        if (!path) return
        const list = sources.map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        list.push({ path })
        if (await patchConfig({ sources: list }, '已添加来源：' + path)) {
          setNewSource((current) => current.trim() === path ? '' : current)
        }
      }, [newSource, patchConfig, sources])

      const removeSource = useCallback((target) => {
        const list = sources
          .filter((item) => item.id !== target.id)
          .map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        patchConfig({ sources: list }, '已移除来源')
      }, [patchConfig, sources])

      const addDshSource = useCallback(() => {
        const list = sources.map((item) => ({ kind: item.kind, path: item.path, enabled: item.enabled }))
        list.push({ kind: 'dsh' })
        patchConfig({ sources: list }, '已添加 dsh 会话来源')
      }, [patchConfig, sources])

      const addOutput = useCallback(async () => {
        const path = newOutput.trim()
        if (!path) return
        const list = outputs.map((item) => item.path)
        list.push(path)
        if (await patchConfig({ outputs: list }, '已添加保存位置')) {
          setNewOutput((current) => current.trim() === path ? '' : current)
        }
      }, [newOutput, outputs, patchConfig])

      const removeOutput = useCallback((target) => {
        const list = outputs.filter((item) => item.path !== target.path).map((item) => item.path)
        patchConfig({ outputs: list }, '已移除保存位置')
      }, [outputs, patchConfig])

      const addProject = useCallback(async () => {
        const path = newProject.trim()
        if (!path) return
        const comparable = (value) => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        const existing = projects.find((item) => comparable(item.path) === comparable(path))
        if (existing) {
          const label = existing.scope === 'study' ? '学习' : '工作'
          say('warn', existing.scope === scope ? '该文件夹已在' + label + '项目中。' : '该文件夹已属于' + label + '项目。如需更改类型，请先在' + label + '页移除，再在当前页添加。')
          return
        }
        const list = projects.map((item) => ({ name: item.name, path: item.path, scope: item.scope }))
        list.push({ path, scope })
        if (await patchConfig({ projects: list }, '已添加项目：' + path)) {
          setNewProject((current) => current.trim() === path ? '' : current)
        }
      }, [newProject, patchConfig, projects, say, scope])

      const removeProject = useCallback((target) => {
        const list = projects.filter((item) => item.id !== target.id).map((item) => ({ name: item.name, path: item.path, scope: item.scope }))
        patchConfig({ projects: list }, '已移除项目')
      }, [patchConfig, projects])

      const saveReportProjects = useCallback((list, message) => {
        patchConfig({ reportProjects: list }, message)
      }, [patchConfig])

      const addReportProject = useCallback(() => {
        const name = newProjectName.trim()
        if (!name) return
        if (reportProjects.some((item) => item.name === name)) {
          say('warn', '已有同名项目：' + name)
          return
        }
        const list = reportProjects.map((item) => ({ name: item.name, keywords: item.keywords }))
        list.push({ name, keywords: newProjectKeywords })
        saveReportProjects(list, '已添加汇报项目：' + name)
        setNewProjectName('')
        setNewProjectKeywords('')
      }, [newProjectKeywords, newProjectName, reportProjects, saveReportProjects, say])

      const renameReportProject = useCallback((target, name, keywords) => {
        const nextName = String(name || '').trim()
        const nextKeys = String(keywords || '').trim()
        if (!nextName) {
          say('warn', '项目名称不能为空')
          return
        }
        if (nextName === target.name && nextKeys === (target.keywords || []).join('、')) return
        if (reportProjects.some((item) => item.id !== target.id && item.name === nextName)) {
          say('warn', '已有同名项目：' + nextName)
          return
        }
        const list = reportProjects.map((item) => item.id === target.id ? { name: nextName, keywords: nextKeys } : { name: item.name, keywords: item.keywords })
        saveReportProjects(list, '已更新汇报项目：' + nextName)
      }, [reportProjects, saveReportProjects, say])

      const removeReportProject = useCallback((target) => {
        const list = reportProjects.filter((item) => item.id !== target.id).map((item) => ({ name: item.name, keywords: item.keywords }))
        saveReportProjects(list, '已移除汇报项目：' + target.name)
      }, [reportProjects, saveReportProjects])

      const meta = (status && status.meta) || null
      const stats = (meta && meta.stats) || null
      const counts = (meta && meta.counts) || null
      const hasReport = Boolean(status && status.hasReport)
      const blocked = Boolean(busy) || loading
      const periodLabel = (PERIODS.find((item) => item.key === period) || PERIODS[0]).label

      const short = (status && status.shortLabel) || { text: periodLabel, weekday: null }
      const rangeText = short.text

      return h(
        'div',
        { style: S.root, className: 'pw-panel pw-rep' },
        h('style', null, BASE_CSS + [
              '.pw-rep-scope{border:0;background:transparent;color:' + C.dim + ';padding:0 22px;height:28px;border-radius:7px;font:inherit;font-size:13px;cursor:pointer}',
              '.pw-rep-scope[data-on="1"]{background:' + C.base + ';color:' + C.text + ';font-weight:500;box-shadow:0 1px 4px rgba(0,0,0,.10)}',
              '.pw-rep-scope:hover{color:' + C.text + '}',
              '.pw-rep-tab{border:none;background:transparent;color:' + C.dim + ';border-radius:6px;padding:0 10px;height:28px;font-size:12px;cursor:pointer;font-family:inherit;transition:background 120ms ease,color 120ms ease}',
              '.pw-rep-tab:hover{background:' + C.layer2 + '}',
              '.pw-rep-tab[data-on="1"]{background:' + C.base + ';color:' + C.text + ';box-shadow:0 1px 2px rgba(0,0,0,0.08)}',
              '.pw-rep-link{border:none;background:transparent;color:' + C.brand + ';font-size:13px;cursor:pointer;padding:0;font-family:inherit;line-height:22px}',
              '.pw-rep-link:hover{text-decoration:underline;text-underline-offset:3px}',
              '.pw-rep-link[disabled]{color:' + C.faint + ';cursor:default}',
              '.pw-rep-link[disabled]:hover{color:' + C.faint + '}',
              '.pw-rep-nav{border:none;background:transparent;color:' + C.dim + ';width:28px;height:34px;line-height:1;font-size:14px;cursor:pointer;padding:0;border-radius:6px;font-family:inherit}',
              '.pw-rep-nav:hover{background:' + C.layer2 + ';color:' + C.text + '}',
              '.pw-rep-nav[disabled]{color:' + C.borderStrong + ';cursor:default;background:transparent}',
              '.pw-rep-rp input:focus{border-color:' + C.borderStrong + ';background:' + C.base + ';color:' + C.text + ';outline:none}',
        ].join('\n')),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '报告'),
              h('button', { type: 'button', style: S.primary, disabled: blocked || !status || (period === 'daily' && !scopedProjects.length), onClick: generate }, busy === 'generate' ? '生成中…' : '立即生成')),
          ),
          h('div', { style: S.scopeTabs, role: 'group', 'aria-label': '报告空间' }, SCOPES.map((item) =>
            h('button', { key: item.key, type: 'button', className: 'pw-rep-scope', 'data-on': item.key === scope ? '1' : '0', 'aria-pressed': item.key === scope, onClick: () => switchScope(item.key) }, item.label),
          )),
          h('div', { style: S.toolbar, className: 'pw-report-toolbar' },
            h('div', { style: S.tabs, role: 'group', 'aria-label': '报告周期' }, PERIODS.map((item) =>
              h('button', { key: item.key, type: 'button', className: 'pw-rep-tab', 'data-on': item.key === period ? '1' : '0', 'aria-pressed': item.key === period, onClick: () => switchPeriod(item.key) }, item.label),
            )),
            h('div', { style: S.navGroup },
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '上一期', disabled: loading || !status?.prevKey, onClick: () => move(-1) }, '‹'),
              h('span', { style: S.dateText }, rangeText),
              short.weekday ? h('span', { style: S.weekday }, short.weekday) : null,
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '下一期', disabled: loading || !status?.nextKey || status.isCurrent, onClick: () => move(1) }, '›'),
              h('button', { type: 'button', className: 'pw-rep-link', style: { marginLeft: 4, visibility: status && !status.isCurrent ? 'visible' : 'hidden' }, disabled: loading || !status || status.isCurrent, onClick: () => navigate({ scope, period, key: null }) }, '回到当前'),
            ),
          ),

          h('div', { style: S.content, className: 'pw-report-content' },
            h(Section, {
                  title: '定时任务',
                  meta: schedule.enabled && schedule.nextRunAt
                    ? '下次运行：' + when(schedule.nextRunAt)
                    : null,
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
                }),

            h(Notice, { note }),

            h(Record, {
              title: scopeLabel + periodLabel,
              time: hasReport ? when(status.drafts?.[0]?.at) : null,
              status: hasReport ? (meta?.sourceErrors?.length || stats?.errors ? '数据不完整' : '已生成') : null,
              tone: meta?.sourceErrors?.length || stats?.errors ? 'warn' : null,
              empty: status ? '本期尚未生成' : '读取中…',
              stats: hasReport ? [
                stats ? { label: '会话', value: stats.sessions || 0 } : null,
                stats?.errors ? { label: '报错', value: stats.errors, tone: 'err' } : null,
                ...['dsh', 'codex', 'claude', 'workbuddy']
                  .filter(name => counts?.[name])
                  .map(name => ({ label: SOURCE_LABEL[name], value: counts[name] })),
                meta?.durationMs != null ? { label: '耗时', value: elapsed(meta.durationMs) } : null,
              ] : [],
              body: [
                meta?.sourceErrors?.length ? h('div', { role: 'alert', style: S.issues },
                  '数据可能不完整：', meta.sourceErrors.map(item => item.message || item.error || '来源读取失败').join('；')) : null,
                hasReport
                  ? h(
                      'div',
                      { style: S.fileRow, className: 'pw-report-file' },
                      h('span', { style: S.filePath, }, status.filePath),
                      h(
                        'span',
                        { style: S.fileActions },
                        h('button', { type: 'button', className: 'pw-rep-link', onClick: () => setPreview(!preview) }, preview ? '收起' : '预览'),
                      ),
                    )
                  : null,
                preview && hasReport && status.text
                  ? h('div', { style: S.preview }, h(Doc, { text: status.text }))
                  : null,
              ],
            }),

            h(Section, {
              title: scopeLabel + '项目',
              body: h(
                'div',
                null,
                h(PathList, {
                  busy: blocked,
                  rows: scopedProjects.map((item) => ({
                    key: item.id,
                    path: item.path,
                    readable: item.readable,
                    onRemove: () => removeProject(item),
                  })),
                  empty: !status ? '正在读取项目' : '添加文件夹后即可生成' + scopeLabel + '日报',
                }),
                h(AddRow, {
                  value: newProject,
                  placeholder: 'D:\\WorkingSet\\某个项目',
                  busy: blocked || !status,
                  onChange: setNewProject,
                  onAdd: addProject,
                }),
              ),
            }),

            scope === 'work' ? h(Section, {
              title: '汇报项目',
              desc: '周报、月报按这些名称归并；关键词用来判断归属，可留空',
              body: h(
                'div',
                null,
                reportProjects.length > 0
                  ? h('div', { style: S.rpList }, reportProjects.map((item) =>
                      h('div', { key: item.id, style: S.rpRow, className: 'pw-rep-rp' },
                        h('input', {
                          type: 'text',
                          style: S.rpName,
                          defaultValue: item.name,
                          disabled: blocked,
                          'aria-label': '项目名称',
                          onBlur: (event) => renameReportProject(item, event.target.value, (item.keywords || []).join('、')),
                          onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
                        }),
                        h('input', {
                          type: 'text',
                          style: S.rpKeys,
                          defaultValue: (item.keywords || []).join('、'),
                          placeholder: '关键词，用顿号分隔',
                          disabled: blocked,
                          'aria-label': '项目关键词',
                          onBlur: (event) => renameReportProject(item, item.name, event.target.value),
                          onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
                        }),
                        h('button', { type: 'button', style: S.fieldAction, disabled: blocked, onClick: () => removeReportProject(item) }, '移除'),
                      ),
                    ))
                  : h('div', { style: S.rpEmpty }, '尚未设置，周报会按日报里出现的项目名归并'),
                h('div', { style: S.rpAdd },
                  h('input', {
                    type: 'text',
                    style: S.rpName,
                    value: newProjectName,
                    placeholder: '项目名称，例如 漏损智能体',
                    disabled: blocked,
                    'aria-label': '新项目名称',
                    onChange: (event) => setNewProjectName(event.target.value),
                  }),
                  h('input', {
                    type: 'text',
                    style: S.rpKeys,
                    value: newProjectKeywords,
                    placeholder: '关键词，用顿号分隔（可留空）',
                    disabled: blocked,
                    'aria-label': '新项目关键词',
                    onChange: (event) => setNewProjectKeywords(event.target.value),
                    onKeyDown: (event) => { if (event.key === 'Enter') addReportProject() },
                  }),
                  h('button', { type: 'button', style: S.ghost, disabled: blocked || !newProjectName.trim(), onClick: addReportProject }, '添加'),
                ),
              ),
            }) : null,

            h('details', { style: S.settings },
              h('summary', { style: S.settingsSummary }, '来源与存储设置'),
              h(Section, {
                title: '会话来源',
                body: h(
                  'div',
                  null,
                  h(PathList, {
                    busy: blocked,
                  rows: sources.map((item) => ({
                      key: item.id,
                      path: item.builtin ? 'dsh 会话记录' : item.path,
                      readable: item.readable,
                      onRemove: () => removeSource(item),
                    })),
                    empty: '尚未添加会话来源',
                  }),
                  h(AddRow, {
                    value: newSource,
                    placeholder: 'Agent 会话目录或独立 Git 会话仓库目录',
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
                ),
              }),

              h(Section, {
                title: '保存根目录',
                desc: '分别保存到 work / study；首个目录为主要位置',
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
                    placeholder: 'E:\\备份\\报告',
                    busy: blocked,
                    onChange: setNewOutput,
                    onAdd: addOutput,
                  }),
                ),
              }),
            ),
          ),
        ),
      )
    }

    const S = {
      ...BASE_STYLES,
      content: { display: 'block' },
      scopeTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 8, background: C.layer2 },
      toolbar: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', padding: '16px 0 20px' },
      tabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2 },
      navGroup: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      dateText: { fontSize: 14, fontWeight: 500, color: C.text, letterSpacing: '-0.01em' },
      weekday: { fontSize: 12, color: C.dim },
      fileRow: { display: 'flex', alignItems: 'center', gap: '4px 16px', flexWrap: 'wrap' },
      rpList: { display: 'grid', gap: 8 },
      rpRow: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.4fr) 56px', gap: 8, alignItems: 'center' },
      rpName: { border: '1px solid transparent', background: C.layer1, color: C.text, borderRadius: 8, padding: '0 12px', height: 36, fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box', minWidth: 0 },
      rpKeys: { border: '1px solid transparent', background: C.layer1, color: C.dim, borderRadius: 8, padding: '0 12px', height: 36, fontSize: 12, fontFamily: 'inherit', boxSizing: 'border-box', minWidth: 0 },
      rpAdd: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.4fr) 72px', gap: 8, alignItems: 'center', marginTop: 12 },
      rpEmpty: { fontSize: 12, color: C.dim, lineHeight: 1.8, marginBottom: 4 },
      fileActions: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 16, flex: '0 0 auto' },
      filePath: { flex: '1 1 320px', minWidth: 0, fontSize: 12, color: C.dim, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 20 + 'px' },
      preview: { maxHeight: 560, overflow: 'auto', borderRadius: 10, background: C.layer1, padding: 20 },
      doc: { fontSize: 13, lineHeight: 1.78, color: C.text, wordBreak: 'break-word', overflowWrap: 'anywhere' },
      docH1: { fontSize: 21, lineHeight: 1.4, fontWeight: 650, letterSpacing: '-0.02em', marginBottom: 14 },
      docH2: { fontSize: 17, lineHeight: 1.5, fontWeight: 650, color: C.text, marginTop: 28, marginBottom: 10 },
      docH3: { fontSize: 14, lineHeight: 1.6, fontWeight: 600, color: C.text, marginTop: 18, marginBottom: 6 },
      docQuote: { fontSize: 11.5, color: C.dim, paddingLeft: 10, borderLeft: '2px solid ' + C.border, marginBottom: 10 },
      docP: { margin: '0 0 7px', minWidth: 0 },
      docBullet: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0' },
      bullet: { color: C.dim, flex: '0 0 14px', textAlign: 'center', lineHeight: '23px' },
      bulletNumber: { color: C.dim, flex: '0 0 24px', textAlign: 'right', lineHeight: '23px', fontVariantNumeric: 'tabular-nums' },
      docBulletText: { flex: 1, minWidth: 0 },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, background: C.layer1, borderRadius: 4, padding: '1px 4px', wordBreak: 'break-all' },
    }

    // Shared panel primitives. Kept identical in both self-contained client bundles.
    function createPanelUI(React) {
      const h = React.createElement
      const C = {
        base: 'var(--dsw-alias-bg-base, #ffffff)',
        layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
        layer2: 'var(--dsw-alias-bg-layer-2, #eef0f4)',
        border: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
        borderStrong: 'var(--dsw-alias-border-l2, rgba(0,0,0,0.16))',
        text: 'var(--dsw-alias-label-primary, #111827)',
        dim: 'var(--dsw-alias-label-secondary, #6b7280)',
        faint: 'var(--dsw-alias-label-tertiary, rgba(17,24,39,0.45))',
        brand: 'var(--dsw-alias-brand-primary, #2563eb)',
        ok: 'var(--dsw-alias-state-success-primary, #10b981)',
        warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
        err: 'var(--dsw-alias-state-error-primary, #ef4444)',
      }
      const mono = 'ui-monospace, SFMono-Regular, Consolas, monospace'
      const S = {
        input: { flex: 1, minWidth: 0, border: '1px solid ' + C.border, background: C.base, color: C.text, borderRadius: 8, padding: '0 12px', height: 36, fontSize: 12, fontFamily: 'inherit', boxSizing: 'border-box' },
        root: { height: '100%', overflow: 'auto', scrollbarGutter: 'stable', overflowAnchor: 'none', background: C.layer1, color: C.text, fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, containerType: 'inline-size' },
        shell: { maxWidth: 1040, margin: '0 auto', padding: '36px 36px 64px', boxSizing: 'border-box', width: '100%' },
        header: { paddingBottom: 24 },
        headerTop: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, flexWrap: 'wrap' },
        title: { margin: 0, fontSize: 26, fontWeight: 650, letterSpacing: '-0.04em', lineHeight: 1.3 },
        subtitle: { marginTop: 8, fontSize: 12, color: C.dim, lineHeight: 1.8 },
        metaLine: { marginTop: 8, fontSize: 12, color: C.dim },
        section: { padding: 24, marginBottom: 16, border: '1px solid ' + C.border, borderRadius: 14, background: C.base, minWidth: 0 },
        head: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' },
        headText: { flex: '1 1 180px', minWidth: 0 },
        sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600, lineHeight: '24px', display: 'flex', alignItems: 'center' },
        desc: { marginTop: 4, fontSize: 12, color: C.dim, lineHeight: 1.8, maxWidth: 640 },
        tools: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
        body: { marginTop: 18 },
        primary: { border: '1px solid ' + C.brand, background: C.brand, color: '#fff', borderRadius: 9, padding: '0 20px', height: 38, minWidth: 94, fontSize: 13, fontWeight: 550, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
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
        settings: { marginTop: 28 },
        settingsSummary: { cursor: 'pointer', fontSize: 13, fontWeight: 550, color: C.dim, padding: '4px 0 18px', userSelect: 'none' },
        statLine: { display: 'flex', gap: '4px 20px', flexWrap: 'wrap', fontSize: 12, color: C.dim, lineHeight: '22px' },
        num: { fontSize: 13, fontWeight: 600, color: C.text, marginLeft: 6, fontVariantNumeric: 'tabular-nums' },
        issues: { fontSize: 12, color: C.warn, lineHeight: 1.7, overflowWrap: 'anywhere' },
        note: { position: 'fixed', right: 24, bottom: 24, zIndex: 100, maxWidth: 'min(420px, calc(100% - 48px))', fontSize: 13, lineHeight: '22px', border: '1px solid ' + C.border, padding: '12px 16px', borderRadius: 10, background: C.base, overflowWrap: 'anywhere', boxShadow: '0 2px 8px rgba(0,0,0,0.06)' },
      }
      const css = [
        '.pw-panel *{box-sizing:border-box}',
        '.pw-panel button,.pw-panel input,.pw-panel select{font-family:inherit}',
        '.pw-panel button,.pw-panel input,.pw-panel select,.pw-panel summary{transition:background .15s,border-color .15s}',
        '.pw-panel :is(button,input,select,summary):focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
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
      function Record({ title, time, status, tone, empty = '暂无记录', stats = [], body }) {
        const items = stats.filter(Boolean)
        const details = React.Children.toArray(body)
        return h('section', { style: { ...S.section, padding: '16px 24px' }, className: 'pw-panel-section pw-record', 'aria-label': title },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px 16px' } },
            h('h2', { style: S.sectionTitle }, title),
            h('div', { className: 'pw-record-meta', style: { display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12, color: C.dim, lineHeight: '22px' } },
              time ? h('span', null, time) : null,
              time && status ? h('span', { 'aria-hidden': true }, '·') : null,
              h('span', { style: { color: C[tone] || C.dim } }, status || (!time ? empty : null)))),
          items.length ? h('div', { style: { ...S.statLine, marginTop: 8 }, className: 'pw-panel-stats' }, items.map(item =>
            h('span', { key: item.label }, item.label, h('b', { style: { ...S.num, color: C[item.tone] || C.text } }, item.value)))) : null,
          details.length ? h('div', { className: 'pw-record-body', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 } }, details) : null)
      }
      function Switch({ checked, onChange, disabled, label = '定时任务' }) {
        return h('button', { type: 'button', role: 'switch', 'aria-label': label, 'aria-checked': Boolean(checked), onClick: onChange, disabled,
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: checked ? 'flex-end' : 'flex-start', width: 38, height: 22, padding: 2, border: 0, borderRadius: 999, background: checked ? C.brand : C.borderStrong, cursor: 'pointer', flex: '0 0 auto' } },
        h('span', { style: { width: 18, height: 18, borderRadius: '50%', background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,.18)' } }))
      }
      function PathList({ rows = [], empty = '暂无配置', onRemove, busy }) {
        if (!rows.length) return h('div', { style: S.empty }, empty)
        return h('div', { style: S.list, className: 'pw-path-list' }, rows.map(row => h('div', { key: row.key || row.path, style: S.pathRow, className: 'pw-path-row' },
          h('div', { style: { ...S.pathField, minWidth: 0 }, className: 'pw-path-field' },
            h('span', { style: S.fieldPath }, row.path),
            row.readable === false ? h('span', { style: { fontSize: 12, color: C.warn, flex: '0 0 auto' } }, '无法访问') : null),
          row.onRemove || onRemove ? h('button', { type: 'button', style: { ...S.fieldAction, color: C.err }, className: 'pw-path-remove', 'aria-label': '移除 ' + row.path, disabled: busy, onClick: row.onRemove || (() => onRemove(row)) }, '移除') : null)))
      }
      function AddRow({ value, onChange, onAdd, placeholder, busy }) {
        const disabled = busy || !value.trim()
        return h('div', { style: { ...S.pathRow, marginTop: 8 }, className: 'pw-path-row pw-path-add-row' },
          h('div', { style: { ...S.pathField, minWidth: 0 }, className: 'pw-path-field pw-path-add' },
            h('input', { style: S.pathInput, value, placeholder, 'aria-label': placeholder, spellCheck: false, disabled: busy, onChange: event => onChange(event.target.value), onKeyDown: event => { if (event.key === 'Enter' && !disabled) onAdd() } })),
          h('button', { type: 'button', className: 'pw-path-add-button', style: { ...S.fieldAction, color: C.brand }, disabled, onClick: onAdd }, '添加'))
      }
      function Notice({ note }) {
        if (!note) return null
        const color = C[note.tone] || C.dim
        return h('div', { role: 'status', 'aria-live': 'polite', style: { ...S.note, color } }, note.text)
      }
      return { C, styles: S, css, Section, Record, Switch, PathList, AddRow, Notice }
    }
    // End shared panel primitives.

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
      },
    }
  },
})
