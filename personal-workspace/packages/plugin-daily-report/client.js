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

    const SOURCE_LABEL = { dsh: 'dsh', codex: 'Codex', claude: 'Claude' }

    const SCOPES = [
      { key: 'work', label: '工作' },
      { key: 'study', label: '学习' },
    ]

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

    function stamp(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
      const today = new Date()
      if (date.toDateString() === today.toDateString()) return clock
      return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + clock
    }

    function when(ms) {
      if (!ms) return '—'
      const date = new Date(ms)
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
        else if (/^\s*-\s/.test(line)) {
          const indent = /^\s*/.exec(line)[0].length
          nodes.push(
            h(
              'div',
              { key: index, style: { ...S.docBullet, paddingLeft: indent >= 2 ? 18 : 0 } },
              h('span', { style: S.bullet }, '·'),
              h('span', { style: S.docBulletText }, inline(line.replace(/^\s*-\s/, ''))),
            ),
          )
        } else if (/^\s*\d+[.、)]\s/.test(line)) {
          const marker = /^\s*(\d+)/.exec(line)[1]
          nodes.push(
            h(
              'div',
              { key: index, style: S.docBullet },
              h('span', { style: S.bulletNumber }, marker + '.'),
              h('span', { style: S.docBulletText }, inline(line.replace(/^\s*\d+[.、)]\s/, ''))),
            ),
          )
        } else if (!line.trim()) nodes.push(h('div', { key: index, style: { height: 6 } }))
        else nodes.push(h('p', { key: index, style: S.docP }, inline(line)))
      })
      return h('div', { style: S.doc }, nodes)
    }

    /* ---------------------------- 部件 ---------------------------- */

    function Section(props) {
      return h(
        'section',
        { style: S.section, className: 'pw-panel-section' + (props.featured ? ' pw-report-result' : props.compact ? ' pw-report-schedule' : '') },
        h(
          'div',
          { style: S.head },
          h(
            'div',
            { style: S.headText },
            h('h2', { style: S.sectionTitle, className: 'pw-report-section-title' }, props.title),
            props.desc ? h('div', { style: S.desc }, props.desc) : null,
          ),
          props.tools ? h('div', { style: S.tools }, props.tools) : null,
        ),
        props.body ? h('div', { style: S.body }, props.body) : null,
      )
    }

    function Switch(props) {
      const on = Boolean(props.checked)
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-label': '定时生成',
          'aria-checked': on,
          onClick: props.onChange,
          disabled: props.disabled,
          style: {
            width: 38,
            height: 22,
            borderRadius: 999,
            border: 'none',
            padding: 2,
            cursor: props.disabled ? 'default' : 'pointer',
            background: on ? C.brand : C.borderStrong,
            opacity: props.disabled ? 0.5 : 1,
            transition: 'background 140ms ease',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: on ? 'flex-end' : 'flex-start',
            flex: '0 0 auto',
          },
        },
        h('span', { style: { width: 18, height: 18, borderRadius: '50%', background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,0.25)', display: 'block' } }),
      )
    }

    function PathList(props) {
      if (!props.rows || props.rows.length === 0) return h('div', { style: S.empty }, props.empty || '暂无配置')
      return h('div', { style: S.list, className: 'pw-path-list' }, props.rows.map((row) =>
        h('div', { key: row.key, style: S.pathField, className: 'pw-path-field ' + (props.projects ? 'pw-report-project' : 'pw-panel-path') },
          h('span', { style: S.fieldPath }, row.path),
          row.onRemove ? h('button', { type: 'button', style: { ...S.fieldAction, color: C.err }, className: 'pw-path-remove', 'aria-label': '移除', onClick: row.onRemove }, '移除') : null,
        ),
      ))
    }

    function AddRow(props) {
      const disabled = props.busy || !props.value.trim()
      return h(
        'div',
        { style: { ...S.pathField, marginTop: 8 }, className: 'pw-path-field pw-path-add' },
        h('input', {
          style: S.input,
          value: props.value,
          placeholder: props.placeholder,
          'aria-label': props.placeholder,
          spellCheck: false,
          onChange: (event) => props.onChange(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !disabled) props.onAdd()
          },
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'pw-path-add-button',
            'aria-label': '添加',
            style: { ...S.fieldAction, color: C.brand, opacity: disabled ? 0.45 : 1, cursor: disabled ? 'default' : 'pointer' },
            disabled,
            onClick: props.onAdd,
          },
          '添加',
        ),
      )
    }

    /* ---------------------------- 面板 ---------------------------- */

    function Workbench() {
      const [scope, setScope] = useState('work')
      const [period, setPeriod] = useState('daily')
      const [key, setKey] = useState(null)
      const [status, setStatus] = useState(null)
      const [sharedConfig, setSharedConfig] = useState(null)
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(null)
      const [preview, setPreview] = useState(false)
      const [newSource, setNewSource] = useState('')
      const [newOutput, setNewOutput] = useState('')
      const [newProject, setNewProject] = useState('')
      const [cronDraft, setCronDraft] = useState(null)
      const alive = useRef(true)
      const activeSelection = useRef(scope + ':' + period)
      const loadSequence = useRef(0)
      activeSelection.current = scope + ':' + period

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

      const load = useCallback(async (nextPeriod, nextKey) => {
        const sequence = ++loadSequence.current
        const query = new URLSearchParams({ scope, period: nextPeriod })
        if (nextKey) query.set('key', nextKey)
        const result = await callJson(STATUS_URL + '?' + query.toString())
        if (!alive.current || activeSelection.current !== scope + ':' + nextPeriod || sequence !== loadSequence.current) return null
        if (!result.ok) {
          say('err', '读取失败：' + (result.error || ''))
          return null
        }
        setStatus(result)
        setSharedConfig(result.config)
        setKey(result.key)
        return result
      }, [say, scope])

      useEffect(() => {
        load(period, key)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [period, scope])

      useEffect(() => {
        const timer = window.setInterval(() => load(period, key), 30_000)
        return () => window.clearInterval(timer)
      }, [key, load, period])

      const switchPeriod = useCallback((next) => {
        if (next === period) return
        setStatus(null)
        setKey(null)
        setNote(null)
        setPreview(false)
        setPeriod(next)
      }, [period])

      const switchScope = useCallback((next) => {
        if (next === scope) return
        setStatus(null)
        setKey(null)
        setNote(null)
        setPreview(false)
        setNewProject('')
        setScope(next)
      }, [scope])

      const move = useCallback((delta) => {
        if (!status) return
        const next = delta < 0 ? status.prevKey : status.nextKey
        if (!next) return
        setKey(next)
        setPreview(false)
        load(period, next)
      }, [load, period, status])

      const generate = useCallback(async () => {
        setBusy('generate')
        say('info', '正在汇总记录并生成报告…')
        const result = await callJson(GENERATE_URL, pointsTo({ scope, period, key }))
        setBusy('')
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
        setPreview(false)
        await load(period, key)
      }, [key, load, period, say, scope])

      const patchConfig = useCallback(async (patch, message) => {
        setBusy('config')
        try {
          const result = await callJson(CONFIG_URL, pointsTo(patch))
          if (!alive.current) return false
          if (!result.ok) {
            say('err', result.error === 'bad-cron' ? (result.message || 'cron 表达式不合法') : '设置失败：' + (result.error || ''))
            return false
          }
          const refreshed = await load(period, key)
          if (refreshed && message) say('ok', message)
          return Boolean(refreshed)
        } finally {
          if (alive.current) setBusy('')
        }
      }, [key, load, period, say])

      const config = sharedConfig || { sources: [], outputs: [], projects: [], schedule: { enabled: false, cron: '30 19 * * *' } }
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

      const meta = (status && status.meta) || null
      const stats = (meta && meta.stats) || null
      const counts = (meta && meta.counts) || null
      const hasReport = Boolean(status && status.hasReport)
      const drafts = (status && status.drafts) || []
      const periodLabel = (PERIODS.find((item) => item.key === period) || PERIODS[0]).label

      const short = (status && status.shortLabel) || { text: periodLabel, weekday: null }
      const rangeText = short.text

      return h(
        'div',
        { style: S.root, className: 'pw-rep' },
        h('style', {
          dangerouslySetInnerHTML: {
            __html: [
              '.pw-rep *{box-sizing:border-box}',
              '.pw-rep button,.pw-rep input,.pw-rep summary{transition:background .15s,border-color .15s,box-shadow .15s}',
              '.pw-rep button:focus-visible,.pw-rep summary:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:3px}',
              '.pw-rep input:focus-visible{outline:none}',
              '.pw-rep button:disabled{opacity:.45;cursor:default}',
              '.pw-rep .pw-panel-stats>span{white-space:nowrap}',
              '.pw-rep details[open]>summary{color:' + C.text + '}',
              '@container (max-width:600px){.pw-rep .pw-panel-shell{padding:24px 16px 40px!important}.pw-rep .pw-report-toolbar{gap:12px!important}.pw-rep .pw-panel-section{padding:18px!important}}',

              '.pw-rep-scope{border:0;background:transparent;color:' + C.dim + ';padding:0 22px;height:28px;border-radius:7px;font:inherit;font-size:13px;cursor:pointer}',
              '.pw-rep-scope[data-on="1"]{background:' + C.base + ';color:' + C.text + ';font-weight:500;box-shadow:0 1px 4px rgba(0,0,0,.10)}',
              '.pw-rep-scope:hover{color:' + C.text + '}',
              '.pw-rep-tab{border:none;background:transparent;color:' + C.dim + ';border-radius:6px;padding:0 10px;height:28px;font-size:12px;cursor:pointer;font-family:inherit;transition:background 120ms ease,color 120ms ease}',
              '.pw-rep-tab:hover{background:' + C.layer2 + '}',
              '.pw-rep-tab[data-on="1"]{background:' + C.base + ';color:' + C.text + ';box-shadow:0 1px 2px rgba(0,0,0,0.08)}',
              '.pw-rep-ghost:hover{background:' + C.layer2 + '}',
              '.pw-rep .pw-path-remove{opacity:0;pointer-events:none}',
              '.pw-rep .pw-path-add:focus-within{box-shadow:inset 0 0 0 1px ' + C.border + '}',
              '.pw-rep .pw-path-add-button:focus-visible{outline:none;box-shadow:inset 0 0 0 1px ' + C.border + '}',
              '.pw-rep .pw-path-field:hover .pw-path-remove,.pw-rep .pw-path-field:focus-within .pw-path-remove{opacity:1;pointer-events:auto}',
              '.pw-rep .pw-path-field button:hover:not(:disabled){background:' + C.base + '}',
              '.pw-rep .pw-path-list>.pw-path-field{position:relative}',
              '.pw-rep .pw-path-list>.pw-path-field+.pw-path-field::before{content:"";position:absolute;left:0;right:0;top:-8px;border-top:1px dashed ' + C.border + ';pointer-events:none}',
              '@media(hover:none){.pw-rep .pw-path-remove{opacity:1;pointer-events:auto}}',
              '.pw-rep-remove{color:' + C.dim + ';border-color:transparent;background:transparent}',
              '.pw-rep-remove:hover{color:' + C.err + ';border-color:' + C.err + ';background:' + C.layer1 + '}',
              '.pw-rep-link{border:none;background:transparent;color:' + C.brand + ';font-size:13px;cursor:pointer;padding:0;font-family:inherit;line-height:22px}',
              '.pw-rep-link:hover{text-decoration:underline;text-underline-offset:3px}',
              '.pw-rep-link[disabled]{color:' + C.faint + ';cursor:default}',
              '.pw-rep-link[disabled]:hover{color:' + C.faint + '}',
              '.pw-rep-nav{border:none;background:transparent;color:' + C.dim + ';width:28px;height:34px;line-height:1;font-size:14px;cursor:pointer;padding:0;border-radius:6px;font-family:inherit}',
              '.pw-rep-nav:hover{background:' + C.layer2 + ';color:' + C.text + '}',
              '.pw-rep-nav[disabled]{color:' + C.borderStrong + ';cursor:default;background:transparent}',
            ].join('\n'),
          },
        }),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('h1', { style: S.title }, '报告'),
          ),
          h('div', { style: S.scopeTabs, role: 'group', 'aria-label': '报告空间' }, SCOPES.map((item) =>
            h('button', { key: item.key, type: 'button', className: 'pw-rep-scope', 'data-on': item.key === scope ? '1' : '0', 'aria-pressed': item.key === scope, onClick: () => switchScope(item.key) }, item.label),
          )),
          h('div', { style: S.toolbar, className: 'pw-report-toolbar' },
            h('div', { style: S.tabs, role: 'group', 'aria-label': '报告周期' }, PERIODS.map((item) =>
              h('button', { key: item.key, type: 'button', className: 'pw-rep-tab', 'data-on': item.key === period ? '1' : '0', 'aria-pressed': item.key === period, onClick: () => switchPeriod(item.key) }, item.label),
            )),
            h('div', { style: S.navGroup },
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '上一期', disabled: !status, onClick: () => move(-1) }, '‹'),
              h('span', { style: S.dateText }, rangeText),
              short.weekday ? h('span', { style: S.weekday }, short.weekday) : null,
              h('button', { type: 'button', className: 'pw-rep-nav', 'aria-label': '下一期', disabled: !status || status.isCurrent, onClick: () => move(1) }, '›'),
            ),
            status && !status.isCurrent ? h('button', { type: 'button', className: 'pw-rep-link', onClick: () => { setKey(null); setPreview(false); load(period, null) } }, '回到当前') : null,
            h('button', { type: 'button', style: { ...S.primary, marginLeft: 'auto' }, disabled: Boolean(busy) || !status || (period === 'daily' && !scopedProjects.length), onClick: generate }, busy === 'generate' ? '生成中…' : '立即生成'),
          ),

          h('div', { style: S.content, className: 'pw-report-content' },
            h(Section, {
                  title: '定时任务',
                  compact: true,
                  desc: schedule.enabled
                    ? (schedule.nextRunAt ? '下次将在 ' + when(schedule.nextRunAt) + ' 生成' + scopeLabel + periodLabel : '正在计算下次运行时间')
                    : null,
                  tools: [
                    h('input', {
                      key: 'cron',
                      type: 'text',
                      style: S.cron,
                      value: cronInput,
                      placeholder: DEFAULT_CRONS[period],
                      spellCheck: false,
                      disabled: busy === 'config',
                      onChange: (event) => setCronDraft({ selection: cronSelection, value: event.target.value }),
                      onBlur: (event) => {
                        if (event.relatedTarget?.getAttribute('role') !== 'switch') commitCron()
                      },
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                      },
                      'aria-label': 'cron 表达式',
                    }),
                    h(Switch, { key: 'switch', checked: schedule.enabled, disabled: busy === 'config', onChange: toggleSchedule }),
                  ],
                }),

            note
              ? h('div', {
                  role: 'status', 'aria-live': 'polite',
                  style: {
                    ...S.note,
                    color: note.tone === 'err' ? C.err : note.tone === 'warn' ? C.warn : C.dim,
                    borderColor: note.tone === 'err' ? C.err : note.tone === 'warn' ? C.warn : C.border,
                  },
                }, note.text)
              : null,

            h(Section, {
              title: scopeLabel + periodLabel,
              featured: true,
              desc: !status
                ? '正在读取报告'
                : hasReport
                ? '本期已有 ' + drafts.length + ' 个版本且最近一次生成于 ' + stamp(drafts[0] && drafts[0].at) + (meta ? ' 并耗时 ' + elapsed(meta.durationMs) : '')
                  : '尚未生成',
              body: h(
                'div',
                null,
                !hasReport ? h('div', { style: S.empty }, !status ? '正在读取本期报告' : period === 'daily' && !scopedProjects.length ? '添加' + scopeLabel + '项目文件夹后即可生成日报' : '点击立即生成以汇总当前类型的本期记录') : null,
                h(
                  'div',
                  { style: S.statLine, className: 'pw-panel-stats' },
                  stats
                    ? [
                        h('span', { key: 'sessions' }, '会话 ', h('b', { style: S.num }, String(stats.sessions || 0))),
                        stats.errors
                          ? h('span', { key: 'errors' }, '报错 ', h('b', { style: { ...S.num, color: C.err } }, String(stats.errors)))
                          : null,
                      ]
                    : null,
                  counts
                    ? ['dsh', 'codex', 'claude']
                        .filter((name) => counts[name])
                        .map((name) => h('span', { key: name }, SOURCE_LABEL[name] + ' ', h('b', { style: S.num }, String(counts[name]))))
                    : null,
                ),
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
              ),
            }),

            h(Section, {
              title: scopeLabel + '项目',
              desc: '仅将这些文件夹及其子目录中的会话纳入报告',
              body: h(
                'div',
                null,
                h(PathList, {
                  projects: true,
                  rows: scopedProjects.map((item) => ({
                    key: item.id,
                    path: item.path,
                    readable: item.readable,
                    tag: item.name,
                    meta: item.readable ? '' : '无法访问',
                    onRemove: () => removeProject(item),
                  })),
                  empty: !status ? '正在读取项目' : '添加文件夹后即可生成' + scopeLabel + '日报',
                }),
                h(AddRow, {
                  value: newProject,
                  placeholder: 'D:\\WorkingSet\\某个项目',
                  busy: Boolean(busy) || !status,
                  onChange: setNewProject,
                  onAdd: addProject,
                }),
              ),
            }),

            h('details', { style: S.settings },
              h('summary', { style: S.settingsSummary }, '来源与存储设置'),
              h(Section, {
                title: '会话来源',
                desc: '从这些位置读取项目相关的会话记录',
                body: h(
                  'div',
                  null,
                  h(PathList, {
                    rows: sources.map((item) => ({
                      key: item.id,
                      path: item.builtin ? 'dsh 会话记录' : item.path,
                      readable: item.readable,
                      tag: item.kind === 'dsh' ? 'dsh' : item.kind === 'codex' ? 'Codex' : item.kind === 'claude' ? 'Claude' : '未识别',
                      meta: item.readable ? item.files + ' 个文件' : item.note || '无法访问',
                      onRemove: () => removeSource(item),
                    })),
                    empty: '尚未添加会话来源',
                  }),
                  h(AddRow, {
                    value: newSource,
                    placeholder: 'C:\\Users\\你\\.codex\\sessions',
                    busy: busy === 'config',
                    onChange: setNewSource,
                    onAdd: addSource,
                  }),
                  sources.some((item) => item.kind === 'dsh')
                    ? null
                    : h(
                        'div',
                        { style: { marginTop: 8 } },
                        h('button', { type: 'button', className: 'pw-rep-link', onClick: addDshSource }, '添加 dsh 会话来源'),
                      ),
                ),
              }),

              h(Section, {
                title: '保存根目录',
                desc: '工作报告和学习报告会分别保存到各目录下的 work 和 study 文件夹',
                body: h(
                  'div',
                  null,
                  h(PathList, {
                    rows: outputs.map((item) => ({
                      key: item.path,
                      path: item.path,
                      readable: item.readable,
                      tag: item.primary ? '主要位置' : '同步副本',
                      meta: item.readable ? item.files + ' 份报告（合计）' : '无法访问',
                      onRemove: () => removeOutput(item),
                    })),
                    empty: '尚未设置共用保存根目录',
                  }),
                  h(AddRow, {
                    value: newOutput,
                    placeholder: 'E:\\备份\\报告',
                    busy: busy === 'config',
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

    // Shared scales for the entire panel; report body rendering keeps its own heading hierarchy.
    const UI = Object.freeze({ pageTitle: 26, sectionTitle: 14, body: 13, detail: 12, bodyLine: 22, detailLine: 20, controlHeight: 34 })

    const S = {
      settings: { marginTop: 28 },
      settingsSummary: { cursor: 'pointer', fontSize: 13, fontWeight: 550, color: C.dim, padding: '4px 0 18px', userSelect: 'none' },
      pathField: { display: 'flex', alignItems: 'center', gap: 12, minHeight: 42, padding: '6px 8px 6px 12px', borderRadius: 8, background: C.layer1 },
      fieldPath: { flex: 1, minWidth: 0, fontSize: UI.body, lineHeight: UI.bodyLine + 'px', color: C.text, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflowWrap: 'anywhere' },
      fieldAction: { width: 56, height: 30, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, border: '1px solid ' + C.border, borderRadius: 6, background: C.base, color: C.dim, fontSize: 12, fontFamily: 'inherit', lineHeight: '20px', cursor: 'pointer', flex: '0 0 auto' },
      content: { display: 'block' },
      scopeTabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 8, background: C.layer2 },
      toolbar: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', padding: '16px 0 20px' },
      root: { height: '100%', overflow: 'auto', background: C.layer1, color: C.text, fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, containerType: 'inline-size' },
      shell: { maxWidth: 1040, margin: '0 auto', padding: '36px 36px 64px', boxSizing: 'border-box', width: '100%' },
      header: { paddingBottom: 24 },
      title: { margin: 0, fontSize: UI.pageTitle, fontWeight: 650, letterSpacing: '-0.04em', lineHeight: 1.3 },
      tabs: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: 3, borderRadius: 9, background: C.layer2 },
      navGroup: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      dateText: { fontSize: UI.sectionTitle, fontWeight: 500, color: C.text, letterSpacing: '-0.01em' },
      weekday: { fontSize: UI.detail, color: C.dim },
      note: { position: 'fixed', right: 24, bottom: 24, zIndex: 100, maxWidth: 'min(420px, calc(100% - 48px))', fontSize: UI.body, lineHeight: UI.bodyLine + 'px', padding: '12px 16px', borderRadius: 10, background: C.base, color: C.dim, overflowWrap: 'anywhere', boxShadow: '0 4px 24px rgba(0,0,0,0.12)' },
      section: { padding: 24, marginBottom: 16, border: '1px solid ' + C.border, borderRadius: 14, background: C.base, minWidth: 0 },
      head: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' },
      headText: { flex: '1 1 140px', minWidth: 0 },
      sectionTitle: { margin: 0, fontSize: 14, fontWeight: 600, lineHeight: '24px', display: 'flex', alignItems: 'center' },
      desc: { marginTop: 4, fontSize: 12, color: C.dim, lineHeight: 1.8, maxWidth: 640 },
      tools: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12, flex: '0 0 auto', flexWrap: 'wrap' },
      body: { marginTop: 18 },
      statLine: { display: 'flex', gap: '4px 20px', flexWrap: 'wrap', fontSize: UI.body, color: C.dim, alignItems: 'center', lineHeight: UI.bodyLine + 'px' },
      num: { fontSize: UI.body, fontWeight: 600, color: C.text, marginLeft: 6, fontVariantNumeric: 'tabular-nums' },
      fileRow: { marginTop: 10, display: 'flex', alignItems: 'center', gap: '8px 16px', flexWrap: 'wrap' },
      fileActions: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 16, flex: '0 0 auto' },
      filePath: { flex: '1 1 320px', minWidth: 0, fontSize: UI.detail, color: C.dim, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: UI.detailLine + 'px' },
      preview: { marginTop: 16, maxHeight: 560, overflow: 'auto', borderRadius: 10, background: C.layer1, padding: 20 },
      doc: { fontSize: UI.body, lineHeight: 1.78, color: C.text, wordBreak: 'break-word', overflowWrap: 'anywhere' },
      docH1: { fontSize: 16, fontWeight: 600, letterSpacing: '-0.01em', marginBottom: 10 },
      docH2: { fontSize: UI.body, fontWeight: 600, color: C.text, marginTop: 22, marginBottom: 8 },
      docH3: { fontSize: UI.body, fontWeight: 600, color: C.text, marginTop: 14, marginBottom: 3 },
      docQuote: { fontSize: 11.5, color: C.dim, paddingLeft: 10, borderLeft: '2px solid ' + C.border, marginBottom: 10 },
      docP: { margin: '0 0 7px', minWidth: 0 },
      docBullet: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '2px 0' },
      bullet: { color: C.faint, flex: '0 0 auto', lineHeight: '23px' },
      bulletNumber: { color: C.faint, flex: '0 0 auto', lineHeight: '23px', minWidth: 16 },
      docBulletText: { flex: 1, minWidth: 0 },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, background: C.layer1, borderRadius: 4, padding: '1px 4px', wordBreak: 'break-all' },
      time: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '0 10px', height: 34, fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box' },
      cron: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '0 10px', height: 34, width: 152, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', boxSizing: 'border-box' },
      primary: { border: '1px solid ' + C.brand, background: C.brand, color: '#fff', borderRadius: 9, padding: '0 20px', height: 38, fontSize: 13, fontWeight: 550, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
      list: { display: 'flex', flexDirection: 'column', gap: 16 },
      empty: { fontSize: UI.body, color: C.dim, padding: '8px 0', lineHeight: UI.bodyLine + 'px' },
      input: { flex: 1, minWidth: 0, border: 'none', background: 'transparent', color: C.text, padding: 0, height: 26, fontSize: UI.body, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', boxSizing: 'border-box' },
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
      },
    }
  },
})
