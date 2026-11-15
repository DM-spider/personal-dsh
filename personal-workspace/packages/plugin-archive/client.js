window.__ModuleLoader__.load({
  id: '@local/plugin-archive',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PANEL_KEY = 'archive'
    const STATUS_URL = '/archive/status'
    const RUN_URL = '/archive/run'
    const ASSIGN_URL = '/archive/assign'
    const SCHEDULE_URL = '/archive/schedule'
    const CONFIG_URL = '/archive/config'
    const PROJECT_URL = '/archive/project'

    const { C, styles: BASE_STYLES, css: BASE_CSS, Section, Record, Switch, PathList, AddRow, Notice } = createPanelUI(React)

    async function callJson(url, init) {
      try {
        const res = await fetch(url, init)
        const result = await res.json().catch(() => null)
        if (!res.ok) return { ...(result || {}), ok: false, error: result?.error || 'http-' + res.status }
        return result || { ok: false, error: 'invalid-response' }
      } catch (error) {
        return { ok: false, error: 'network', message: String((error && error.message) || error) }
      }
    }

    function pointsTo(body) {
      return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }
    }

    function when(iso) {
      if (!iso) return '—'
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return '—'
      const today = new Date()
      const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
      if (date.toDateString() === today.toDateString()) return '今天 ' + clock
      const tomorrow = new Date(today)
      tomorrow.setDate(tomorrow.getDate() + 1)
      if (date.toDateString() === tomorrow.toDateString()) return '明天 ' + clock
      return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + clock
    }

    function size(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(0) + ' KB'
      return (value / 1024 / 1024).toFixed(1) + ' MB'
    }

    // 不是所有"没归档成功"都叫失败：同名不同内容保留旧版、目录不可读，都只是提示。
    const ISSUE_LEVEL = {
      'ambiguous-version': 'notice',
      'source-missing': 'warn',
      'too-deep': 'warn',
      'unreadable-dir': 'warn',
      'history-purge-failed': 'warn',
    }

    function issueLabel(item) {
      const code = (item && item.code) || 'issue'
      const body = (item && (item.message || item.path)) || ''
      if (!body) return code
      return item.message ? body : body + '（' + code + '）'
    }

    function issueText(list) {
      const counts = new Map()
      for (const item of list) {
        const label = issueLabel(item)
        counts.set(label, (counts.get(label) || 0) + 1)
      }
      return [...counts.entries()]
        .slice(0, 3)
        .map(([label, count]) => (count > 1 ? label + ' ×' + count : label))
        .join('；')
    }

    /** 一次运行的附带信息：提示归提示、警告归警告、失败才标红。 */
    function issueLines(errors) {
      const list = Array.isArray(errors) ? errors : []
      if (list.length === 0) return null
      const groups = { error: [], warn: [], notice: [] }
      for (const item of list) {
        const level = ISSUE_LEVEL[item && item.code] || 'error'
        groups[level].push(item)
      }
      const rows = []
      if (groups.notice.length > 0) rows.push(h('div', { key: 'notice', style: { ...S.issues, color: C.dim } }, '· 提示：' + issueText(groups.notice)))
      if (groups.warn.length > 0) rows.push(h('div', { key: 'warn', style: { ...S.issues, color: C.warn } }, '· 注意：' + issueText(groups.warn)))
      if (groups.error.length > 0) rows.push(h('div', { key: 'error', style: { ...S.issues, color: C.err } }, '· 失败：' + issueText(groups.error)))
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, rows)
    }

    let archiveWarm = null
    const archiveWarmPromise = callJson(STATUS_URL).then(result => {
      if (result?.ok && !archiveWarm) archiveWarm = result
      return archiveWarm
    }).catch(() => null)

    const ARC_RULES = [
      '.pw-arc-ghost:hover,.pw-arc-menu-item:hover{background:' + C.layer1 + '}',
      '.pw-arc-add:hover{border-color:' + C.brand + ';color:' + C.brand + '}',
      '.pw-arc[data-saving-paths="1"] .pw-path-add-row:has(input:not(:placeholder-shown)) .pw-path-add-button:disabled,.pw-arc[data-saving-paths="1"] .pw-path-row:is(:hover,:focus-within) .pw-path-remove:disabled{opacity:1}',
      '@container (max-width:520px){.pw-arc .pw-sync-field{grid-template-columns:minmax(0,1fr)!important;row-gap:6px!important}.pw-arc .pw-sync-form{gap:16px!important}}',
    ].join('\n')

    function Workbench() {
      const [status, setStatus] = useState(archiveWarm)
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(null)
      const [newRoot, setNewRoot] = useState('')
      const [newSource, setNewSource] = useState('')
      const [menuKey, setMenuKey] = useState(null)
      const pendingAction = useRef(null)
      const [creatingFor, setCreatingFor] = useState(null)
      const [creatingName, setCreatingName] = useState('')
      const [creatingStandalone, setCreatingStandalone] = useState(false)
      const [cronInput, setCronInput] = useState('')
      const alive = useRef(true)
      const loadSequence = useRef(0)

      const load = useCallback(async () => {
        const sequence = ++loadSequence.current
        const result = await callJson(STATUS_URL)
        if (!alive.current || sequence !== loadSequence.current) return
        if (!result.ok) {
          setNote({ tone: 'err', text: '读取状态失败：' + (result.error || '') })
          return
        }
        archiveWarm = result
        setStatus(result)
      }, [])

      useEffect(() => {
        let cancelled = false
        if (!status) {
          archiveWarmPromise.then(result => {
            if (!cancelled && alive.current && result) setStatus(result)
          })
        }
        return () => { cancelled = true }
      }, [status])

      useEffect(() => {
        alive.current = true
        load()
        const timer = window.setInterval(load, 20000)
        return () => { alive.current = false; window.clearInterval(timer) }
      }, [load])

      useEffect(() => {
        if (!menuKey) return undefined
        const onDown = (event) => {
          const target = event.target
          if (target && target.closest && target.closest('[data-pw-arc-menu]')) return
          setMenuKey(null)
        }
        window.addEventListener('mousedown', onDown, true)
        return () => window.removeEventListener('mousedown', onDown, true)
      }, [menuKey])

      const run = useCallback(async () => {
        setBusy('run')
        setNote(null)
        const result = await callJson(RUN_URL, pointsTo({ trigger: 'manual' }))
        if (!result.ok) {
          const friendly = result.error === 'busy'
            ? '归档任务正在进行，请稍后重试。'
            : result.message || '归档失败：' + (result.error || '')
          setNote({ tone: result.error === 'busy' || result.message ? 'warn' : 'err', text: friendly })
          await load()
          setBusy('')
          return
        }
        await load()
        setBusy('')
      }, [load])

      const toggleSchedule = useCallback(async () => {
        if (!status) return
        const next = !status.schedule.enabled
        setBusy('schedule')
        const result = await callJson(SCHEDULE_URL, pointsTo({ enabled: next, cron: cronInput.trim().replace(/\s+/g, ' ') }))
        if (!result.ok) {
          setNote({ tone: 'err', text: '定时设置失败：' + (result.error || '') })
          setBusy('')
          return
        }
        setNote(null)
        await load()
        setBusy('')
      }, [status, load, cronInput])

      const saveCron = useCallback(async () => {
        const value = cronInput.trim().replace(/\s+/g, ' ')
        if (!status || !value || value === status.schedule.cron) return
        setBusy('schedule')
        const result = await callJson(SCHEDULE_URL, pointsTo({ cron: value }))
        if (!result.ok) {
          setNote({ tone: 'err', text: result.error === 'bad-cron' ? (result.message || 'cron 表达式不合法') : '定时设置失败：' + (result.error || '') })
          setBusy('')
          return
        }
        setNote(null)
        await load()
        setBusy('')
      }, [cronInput, load, status])

      const saveConfig = useCallback(async (patch, onCommit) => {
        setBusy('config')
        const result = await callJson(CONFIG_URL, pointsTo(patch))
        setBusy('')
        if (!result.ok) {
          setNote({ tone: 'err', text: '保存失败：' + (result.error || '') })
          return false
        }
        ++loadSequence.current
        setStatus(result)
        onCommit?.()
        setNote(null)
        return true
      }, [])

      const assign = useCallback(async (key, projectId) => {
        if (!projectId) return
        setBusy(key)
        const result = await callJson(ASSIGN_URL, pointsTo({ key, projectId }))
        if (!result.ok) {
          setNote({ tone: 'err', text: '分类失败：' + (result.error || '') })
          setBusy('')
          return
        }
        setNote(null)
        await load()
        setBusy('')
        requestAnimationFrame(() => {
          const section = pendingAction.current?.closest('section')
          const next = section?.querySelector('.pw-arc-ghost') || pendingAction.current
          next?.focus({ preventScroll: true })
        })
      }, [load])

      const roots = (status && status.roots) || []
      const sources = (status && status.sources) || []
      const projects = (status && status.projectsConfigured) || []
      const projectCounts = new Map(((status && status.projects) || []).map((item) => [item.id, item.files]))
      const pending = (status && status.pending) || []
      const last = status && status.lastRun
      const stats = (last && last.stats) || {}
      const schedule = (status && status.schedule) || { enabled: false, cron: '30 18 * * *' }
      const scheduleCron = schedule.cron || ''
      useEffect(() => {
        setCronInput(scheduleCron)
      }, [scheduleCron])

      const createProject = useCallback(async (name) => {
        const value = String(name || '').trim()
        if (!value) return null
        setBusy('project')
        const result = await callJson(PROJECT_URL, pointsTo({ name: value }))
        if (!result.ok) {
          const text = result.error === 'exists' ? '已存在同名文件夹' : result.error === 'reserved-name' ? '该名称由系统保留，请使用其他名称' : result.error === 'bad-name' ? '文件夹名称无效，请重新输入' : result.error
          setNote({ tone: 'err', text: '新建文件夹失败：' + text })
          setBusy('')
          return null
        }
        setNote(null)
        await load()
        setBusy('')
        return result.project
      }, [load])

      const confirmNewProject = useCallback(async () => {
        const key = creatingFor
        const project = await createProject(creatingName)
        if (!project) return
        setCreatingFor(null)
        setCreatingName('')
        if (key) await assign(key, project.id)
      }, [creatingFor, creatingName, createProject, assign])

      const addStandalone = useCallback(async () => {
        const project = await createProject(creatingName)
        if (!project) return
        setCreatingName('')
        setCreatingStandalone(false)
      }, [creatingName, createProject])

      const addRoot = useCallback(async () => {
        const value = newRoot.trim()
        if (!value) return
        await saveConfig({ roots: [...roots.map((item) => item.path), value] }, () => setNewRoot(''))
      }, [newRoot, roots, saveConfig])

      const removeRoot = useCallback(async (row) => {
        const next = roots.filter((item) => item.path !== row.path).map((item) => item.path)
        await saveConfig({ roots: next })
      }, [roots, saveConfig])

      const addSource = useCallback(async () => {
        const value = newSource.trim()
        if (!value) return
        const payload = sources.map((item) => ({ path: item.path, exclude: item.exclude }))
        payload.push({ path: value })
        await saveConfig({ sources: payload }, () => setNewSource(''))
      }, [newSource, sources, saveConfig])

      const removeSource = useCallback(async (row) => {
        const payload = sources
          .filter((item) => item.path !== row.path)
          .map((item) => ({ path: item.path, exclude: item.exclude }))
        await saveConfig({ sources: payload })
      }, [sources, saveConfig])

      const metaLine = useMemo(() => {
        if (!status) return '读取中…'
        const parts = [status.fileCount + ' 份文档']
        if (status.projects && status.projects.length > 0) parts.push(status.projects.length + ' 个项目')
        parts.push(size(status.bytes))
        if (status.pendingCount > 0) parts.push(status.pendingCount + ' 份待分类')
        if (status.roots && status.roots.length > 1) parts.push(status.roots.length + ' 个保存位置')
        return parts.join('  ·  ')
      }, [status])

      return h(
        'div',
        { style: S.root, className: 'pw-panel pw-arc', 'data-saving-paths': busy === 'config' ? '1' : undefined },
        h('style', null, BASE_CSS + ARC_RULES),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h(
            'header',
            { style: S.header },
            h('div', { style: S.headerTop },
              h('div', null,
                h('h1', { style: S.title }, '文档归档'),
              ),
              h('button', { type: 'button', style: Boolean(busy) || !status ? S.primaryDisabled : S.primary, disabled: Boolean(busy) || !status, onClick: run }, busy === 'run' ? '归档中…' : '立即归档'),
            ),
            h('div', { style: S.metaLine }, metaLine),
          ),

          h(Notice, { note }),

          h(Record, {
            title: '最近归档',
            time: last ? when(last.finishedAt) : null,
            status: last ? ({ succeeded: '已完成', partial: '部分完成', failed: '执行失败' }[last.status] || '执行结束') : null,
            tone: last?.status === 'failed' ? 'err' : last?.status === 'partial' ? 'warn' : null,
            empty: status ? '暂无归档记录' : '读取中…',
            stats: last ? [
              { label: '扫描', value: stats.scanned || 0 },
              { label: '新增', value: stats.added || 0 },
              { label: '更新', value: stats.updated || 0 },
              { label: '重复', value: stats.duplicates || 0 },
              { label: '失败', value: stats.failed || 0, tone: stats.failed ? 'err' : null },
            ] : [],
            body: [
              last ? issueLines(last.errors) : null,
              sources.some(item => item.readable === false)
                ? h('div', { role: 'alert', style: S.issues }, '部分来源文件夹无法访问，请展开「来源与存储设置」检查路径。')
                : null,
            ],
          }),

          h(Section, {
            title: '待分类文件',
            badge: status && status.pendingCount ? String(status.pendingCount) : null,
            tools: h(
              'button',
              {
                type: 'button',
                className: 'pw-arc-add',
                ref: pendingAction,
                style: S.iconButton,
                disabled: Boolean(busy),
                'aria-label': '新建文件夹',
                onClick: () => {
                  setCreatingFor(null)
                  setCreatingName('')
                  setCreatingStandalone(!creatingStandalone)
                },
              },
              '+ 新建文件夹',
            ),
            body: pending.length > 0 || creatingStandalone
              ? h(
                  'div',
                  { style: S.pendingList },
                  creatingStandalone
                    ? h(
                        'div',
                        { style: S.createRow },
                        h('input', {
                          type: 'text',
                          value: creatingName,
                          placeholder: '文件夹名称',
                          autoFocus: true,
                          onChange: (event) => setCreatingName(event.target.value),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter') addStandalone()
                            if (event.key === 'Escape') setCreatingStandalone(false)
                          },
                          style: S.input,
                        }),
                        h('button', { type: 'button', className: 'pw-arc-ghost', style: S.ghost, onClick: () => setCreatingStandalone(false) }, '取消'),
                        h('button', { type: 'button', style: S.commit, disabled: Boolean(busy), onClick: addStandalone }, '创建'),
                      )
                    : null,
                  pending.map((item) =>
                    h(
                      'div',
                      { key: item.key, style: S.pendingItem },
                      h(
                        'div',
                        { style: S.pendingRow },
                        h(
                          'div',
                          { style: S.pendingMain },
                          h('div', { style: S.pendingName }, item.name),
                          h('div', { style: S.pendingMeta }, size(item.size) + (item.dateKey ? ' · ' + item.dateKey : '')),
                        ),
                        h(
                          'div',
                          { 'data-pw-arc-menu': true, style: { position: 'relative', flex: '0 0 auto' } },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'pw-arc-ghost',
                              style: { ...S.dropdown, opacity: busy === item.key ? 0.6 : 1 },
                              disabled: Boolean(busy),
                              'aria-expanded': menuKey === item.key,
                              onKeyDown: event => {
                                if (event.key !== 'ArrowDown') return
                                event.preventDefault()
                                const holder = event.currentTarget.parentElement
                                setMenuKey(item.key)
                                requestAnimationFrame(() => holder.querySelector('[data-folder-options] button')?.focus())
                              },
                              onClick: () => setMenuKey(menuKey === item.key ? null : item.key),
                            },
                            h('span', null, busy === item.key ? '分类中…' : '选择文件夹'),
                            h('span', { style: S.chevron }, '▾'),
                          ),
                          menuKey === item.key
                            ? h(
                                'div',
                                { style: S.menu, 'data-folder-options': true, role: 'group', 'aria-label': '选择分类文件夹',
                                  onKeyDown: event => {
                                    const holder = event.currentTarget
                                    if (event.key === 'Escape') {
                                      event.preventDefault()
                                      setMenuKey(null)
                                      holder.parentElement.querySelector('button')?.focus()
                                      return
                                    }
                                    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                                    event.preventDefault()
                                    const buttons = Array.from(holder.querySelectorAll('button:not(:disabled)'))
                                    const current = buttons.indexOf(document.activeElement)
                                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
                                    buttons[next]?.focus()
                                  } },
                                projects.map((project) =>
                                  h(
                                    'button',
                                    {
                                      key: project.id,
                                      type: 'button',
                                      className: 'pw-arc-menu-item',
                                      style: S.menuItem,
                                      disabled: Boolean(busy),
                                      onClick: () => {
                                        setMenuKey(null)
                                        assign(item.key, project.id)
                                      },
                                    },
                                    h('span', { style: S.menuName }, project.name),
                                    h('span', { style: S.menuCount }, String(projectCounts.get(project.id) || 0)),
                                  ),
                                ),
                                h('div', { style: S.menuDivider }),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'pw-arc-menu-item',
                                    style: { ...S.menuItem, color: C.brand },
                                    disabled: Boolean(busy),
                                    onClick: () => {
                                      setMenuKey(null)
                                      setCreatingFor(item.key)
                                      setCreatingName('')
                                    },
                                  },
                                  h('span', { style: S.menuName }, '新建文件夹…'),
                                ),
                              )
                            : null,
                        ),
                      ),
                      creatingFor === item.key
                        ? h(
                            'div',
                            { style: S.createRow },
                            h('input', {
                              type: 'text',
                              value: creatingName,
                              placeholder: '文件夹名称',
                              autoFocus: true,
                              onChange: (event) => setCreatingName(event.target.value),
                              onKeyDown: (event) => {
                                if (event.key === 'Enter') confirmNewProject()
                                if (event.key === 'Escape') setCreatingFor(null)
                              },
                              style: S.input,
                            }),
                            h('button', { type: 'button', className: 'pw-arc-ghost', style: S.ghost, onClick: () => setCreatingFor(null) }, '取消'),
                            h('button', { type: 'button', style: S.commit, disabled: Boolean(busy), onClick: confirmNewProject }, '创建并分类'),
                          )
                        : null,
                    ),
                  ),
                )
              : h('div', { style: S.empty }, status ? '没有待分类文件。' : '正在读取待分类文件…'),
          }),

          h(Section, {
            title: '定时任务',
            meta: schedule.enabled && schedule.nextRunAt ? '下次运行：' + when(schedule.nextRunAt) : null,
            tools: [
              h('input', {
                key: 'cron',
                type: 'text',
                spellCheck: false,
                placeholder: '30 18 * * *',
                value: cronInput,
                disabled: Boolean(busy),
                onChange: (event) => setCronInput(event.target.value),
                onBlur: (event) => { if (event.relatedTarget?.getAttribute('role') !== 'switch') saveCron() },
                onKeyDown: (event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                },
                style: { ...S.time, width: 152, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' },
                'aria-label': 'cron 表达式',
              }),
              h(Switch, { key: 'switch', checked: schedule.enabled, disabled: Boolean(busy), onChange: toggleSchedule }),
            ],
          }),

          h('details', { style: S.settings },
            h('summary', { style: S.settingsSummary }, '来源与存储设置'),
            h(Section, {
              title: '来源文件夹',
              desc: '采集最近 ' + ((status && status.windowDays) || 31) + ' 天的文件',
              body: h(
                'div',
                null,
                h(PathList, {
                  busy: Boolean(busy),
                  rows: sources.map((item) => ({
                    path: item.path,
                    readable: item.readable,
                  })),
                  empty: '尚未添加来源文件夹',
                  onRemove: removeSource,
                }),
                h(AddRow, {
                  value: newSource,
                  placeholder: '输入来源文件夹绝对路径',
                  busy: Boolean(busy),
                  onChange: setNewSource,
                  onAdd: addSource,
                }),
              ),
            }),

            h(Section, {
              title: '归档保存位置',
              desc: '首个目录为主要位置，其余保存副本',
              body: h(
                'div',
                null,
                h(PathList, {
                  busy: Boolean(busy),
                  rows: roots.map((item) => ({
                    path: item.path,
                    readable: item.readable,
                  })),
                  empty: '尚未设置归档保存位置',
                  onRemove: removeRoot,
                }),
                h(AddRow, {
                  value: newRoot,
                  placeholder: '输入输出文件夹绝对路径',
                  busy: Boolean(busy),
                  onChange: setNewRoot,
                  onAdd: addRoot,
                }),
              ),
            }),
          ),
        ),
      )
    }

    const S = {
      ...BASE_STYLES,
      iconButton: BASE_STYLES.ghost,
      commit: { ...BASE_STYLES.primary, height: 34, minWidth: 64, padding: '0 14px', fontSize: 12 },
      createRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0 10px' },
      pendingList: { marginTop: 4, borderTop: '1px solid ' + C.border },
      pendingItem: { borderBottom: '1px solid ' + C.border },
      pendingRow: { display: 'flex', alignItems: 'center', gap: 16, padding: '16px 0' },
      pendingMain: { flex: 1, minWidth: 0 },
      pendingName: { fontSize: 13, fontWeight: 500, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      pendingMeta: { marginTop: 3, fontSize: 11, color: C.faint },
      dropdown: { ...BASE_STYLES.ghost, display: 'inline-flex', alignItems: 'center', gap: 6 },
      chevron: { fontSize: 10, color: C.faint, lineHeight: 1 },
      menu: { position: 'absolute', top: 40, right: 0, width: 216, maxHeight: 280, overflowY: 'auto', background: C.base, border: '1px solid ' + C.border, borderRadius: 10, boxShadow: '0 10px 30px rgba(0,0,0,0.14)', padding: 4, zIndex: 30, display: 'flex', flexDirection: 'column', gap: 1 },
      menuItem: { display: 'flex', alignItems: 'center', gap: 12, width: '100%', border: 'none', background: 'transparent', color: C.text, textAlign: 'left', padding: '7px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' },
      menuName: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      menuCount: { fontSize: 11, color: C.faint, flex: '0 0 auto' },
      menuDivider: { height: 1, background: C.border, margin: '4px 2px' },
      syncForm: { display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 880 },
      syncField: { display: 'grid', gridTemplateColumns: '96px minmax(0, 1fr)', alignItems: 'center', columnGap: 20, rowGap: 8, minWidth: 0 },
      syncLabel: { fontSize: 13, fontWeight: 500, color: C.dim, lineHeight: '22px' },
      syncPaths: { display: 'grid', gap: 28, marginTop: 28, paddingTop: 20, borderTop: '1px solid ' + C.border, maxWidth: 880 },
      syncPathBlock: { display: 'grid', gap: 8, minWidth: 0 },
      syncPathDesc: { margin: 0, fontSize: 12, color: C.dim, lineHeight: 1.8 },
      textButton: { justifySelf: 'start', border: 0, background: 'transparent', color: C.brand, padding: 0, minHeight: 28, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer' },
    }

    // 面板打开前就预取一次状态，之后再进来直接用缓存渲染，不再闪“正在读取”。
    let sessionSyncWarm = null
    const sessionSyncWarmPromise = callJson('/session-sync/status').then((result) => {
      if (result?.ok && !sessionSyncWarm) sessionSyncWarm = result
      return sessionSyncWarm
    }).catch(() => null)

    function SessionSyncPanel() {
      const labels = { dsh: 'DSH', codex: 'Codex', claude: 'Claude Code', workbuddy: 'WorkBuddy' }
      const [state, setState] = useState(sessionSyncWarm)
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(null)
      const [newPath, setNewPath] = useState('')
      const [newRepository, setNewRepository] = useState('')
      const [cronDraft, setCronDraft] = useState(null)
      const [windowDraft, setWindowDraft] = useState(null)
      const writing = useRef(false)
      const revision = useRef(0)
      const loadSequence = useRef(0)
      const running = useRef(false)
      const alive = useRef(true)
      useEffect(() => {
        if (state) return undefined
        let cancelled = false
        sessionSyncWarmPromise.then(result => {
          if (!cancelled && alive.current && result) setState(result)
        })
        return () => { cancelled = true }
      }, [state])
      const refresh = useCallback(async () => {
        if (writing.current) return
        const version = revision.current
        const sequence = ++loadSequence.current
        const next = await callJson('/session-sync/status')
        if (!alive.current || writing.current || version !== revision.current || sequence !== loadSequence.current) return
        if (!next.ok) { setNote({ tone: 'err', text: next.message || next.error || '读取会话状态失败' }); return }
        sessionSyncWarm = next
        setState(next)
      }, [])
      useEffect(() => {
        alive.current = true
        refresh()
        const timer = window.setInterval(refresh, 20_000)
        return () => { alive.current = false; window.clearInterval(timer) }
      }, [refresh])
      const blocked = Boolean(busy || state?.busy)
      const save = async (patch, onCommit) => {
        if (writing.current || running.current || state?.busy) return false
        writing.current = true
        revision.current++
        setBusy('config')
        try {
          const result = await callJson('/session-sync/config', pointsTo(patch))
          if (!alive.current) return false
          if (!result.ok) { setNote({ tone: 'err', text: result.message || result.error || '配置保存失败' }); return false }
          setState(current => ({ ...current, config: result.config }))
          onCommit?.()
          if ('cron' in patch) setCronDraft(null)
          if ('windowDays' in patch) setWindowDraft(null)
          setNote(null)
          return true
        } finally {
          writing.current = false
          revision.current++
          if (alive.current) {
            await refresh()
            setBusy('')
          }
        }
      }
      const run = async () => {
        if (running.current || writing.current || state?.busy) return
        running.current = true
        setBusy('run')
        setNote(null)
        try {
          const result = await callJson('/session-sync/run', pointsTo())
          if (!result.ok && !result.endedAt) setNote({ tone: 'warn', text: result.message || result.error || '同步失败' })
          await refresh()
        } finally { running.current = false; setBusy('') }
      }
      const addSource = async () => {
        const path = newPath.trim()
        if (!path) return
        const key = value => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        if (state.config.sources.some(source => key(source.path) === key(path))) { setNote({ tone: 'warn', text: '这个目录已经添加过了' }); return }
        await save({ sources: [...state.config.sources, { path, enabled: true }] }, () => setNewPath(''))
      }
      const addRepository = async () => {
        const path = newRepository.trim()
        if (path) await save({ repository: path }, () => setNewRepository(''))
      }
      if (!state) return h('div', { style: S.root, className: 'pw-panel pw-arc' },
        h('style', null, BASE_CSS + ARC_RULES),
        h('div', { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '会话'),
              h('button', { type: 'button', style: S.primaryDisabled, disabled: true }, '同步'))),
          h(Notice, { note }),
          h(Record, { title: '最近同步', empty: '正在读取…', stats: [], body: [] }),
          h(Section, { title: '同步设置', body: h('div', { style: S.empty }, '正在读取…') })))
      const config = state.config
      const collector = config.role === 'collector'
      const last = state.last
      const cron = cronDraft ?? config.cron
      const saveCron = () => {
        const value = cron.trim().replace(/\s+/g, ' ')
        if (value !== config.cron) save({ cron: value })
      }
      return h('div', { style: S.root, className: 'pw-panel pw-arc', 'data-saving-paths': busy === 'config' ? '1' : undefined },
        h('style', null, BASE_CSS + ARC_RULES),
        h('div', { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('div', null, h('h1', { style: S.title }, '会话'),
                h('div', { style: S.subtitle }, collector ? '收集端' : '上传端 · 最近 ' + config.windowDays + ' 天')),
              h('button', { type: 'button', style: blocked || !config.repository ? S.primaryDisabled : S.primary, disabled: blocked || !config.repository, onClick: run }, running.current || state.busy ? '同步中…' : collector ? '立即拉取' : '立即上传'))),
          h(Notice, { note }),
          h(Record, {
            title: '最近同步',
            time: last ? when(last.endedAt) : null,
            status: last ? (last.ok ? '已完成' : '未全部完成') : null,
            tone: last && !last.ok ? 'warn' : null,
            empty: '尚未执行同步',
            stats: !collector ? [
              last?.role === 'uploader' && last.sessions !== undefined ? { label: '会话', value: last.sessions } : null,
              last?.role === 'uploader' && last.messages !== undefined ? { label: '新增消息', value: last.messages } : null,
              state.pendingMessages > 0 ? { label: '待上传消息', value: state.pendingMessages } : null,
            ] : [],
            body: [
              state.repositoryError ? h('div', { style: S.issues, role: 'alert' }, state.repositoryError) : null,
              state.deviceErrors?.length ? h('div', { style: S.issues, role: 'alert' }, '设备状态读取失败：' + state.deviceErrors[0].message) : null,
              last && !last.ok ? h('div', { style: S.issues, role: 'alert' }, last.message || '部分来源读取失败，请检查下方设置') : null,
              last?.errors?.length ? h('div', { style: S.issues }, last.errors.map(error => [labels[error.source] || error.source, error.message].filter(Boolean).join('：')).join('；')) : null,
              last?.warnings?.length ? h('div', { style: { ...S.issues, color: C.dim } }, '另有 ' + last.warnings.length + ' 个会话缺少有效工作目录或不在采集目录内，已跳过') : null,
            ],
          }),
          h(Section, {
            title: '定时任务',
            meta: config.enabled && state.nextAt ? '下次运行：' + when(state.nextAt) : null,
            tools: [
              h('input', { key: 'cron', style: S.cron, 'aria-label': 'cron 表达式', value: cron, spellCheck: false, disabled: blocked, onChange: event => setCronDraft(event.target.value),
                onBlur: event => { if (event.relatedTarget?.getAttribute('role') !== 'switch') saveCron() }, onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur() } }),
              h(Switch, { key: 'switch', label: '定时同步', checked: config.enabled, disabled: blocked || !config.repository,
                onChange: () => save({ cron: cron.trim().replace(/\s+/g, ' '), enabled: !config.enabled }) }),
            ],
          }),
          h('div', { className: 'pw-sync-settings' },
            h(Section, {
              title: '同步设置',
              body: h(React.Fragment, null,
              h('div', { style: S.syncForm, className: 'pw-sync-form' },
                h('div', { style: S.syncField, className: 'pw-sync-field' }, h('label', { htmlFor: 'sync-role', style: S.syncLabel }, '本机角色'),
                  h('select', { id: 'sync-role', value: config.role, disabled: blocked, style: { ...S.input, background: C.layer1, fontFamily: 'inherit', flex: '0 0 auto', width: 168, justifySelf: 'start' }, onChange: event => save({ role: event.target.value }) },
                    h('option', { value: 'collector' }, '收集端'), h('option', { value: 'uploader' }, '上传端'))),
                !collector ? h('div', { style: S.syncField, className: 'pw-sync-field' }, h('label', { htmlFor: 'sync-window', style: S.syncLabel }, '采集范围'),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                    h('input', { id: 'sync-window', type: 'number', min: 1, max: 365, step: 1, inputMode: 'numeric', 'aria-label': '采集天数',
                      style: { ...S.input, width: 96, flex: '0 0 96px', background: C.layer1 },
                      value: windowDraft ?? String(config.windowDays), disabled: blocked,
                      onChange: event => setWindowDraft(event.target.value),
                      onBlur: event => {
                        const days = Number(event.target.value)
                        if (!Number.isInteger(days) || days < 1 || days > 365) {
                          setWindowDraft(null)
                          setNote({ tone: 'err', text: '采集范围必须是 1–365 的整数天数' })
                          return
                        }
                        if (days === config.windowDays) setWindowDraft(null)
                        else save({ windowDays: days })
                      },
                      onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur() } }),
                    h('span', { style: { fontSize: 12, color: C.dim } }, '天'))) : null),
              h('div', { style: S.syncPaths, className: 'pw-sync-paths' },
                h('div', { style: S.syncPathBlock, className: 'pw-sync-path-block pw-sync-repository' },
                  h('h3', { style: S.sectionTitle }, '会话仓库'),
                  config.repository
                    ? h(PathList, { rows: [{ path: config.repository }], busy: blocked, onRemove: () => save({ repository: '', enabled: false }) })
                    : h(AddRow, { value: newRepository, placeholder: '填写会话仓库目录', busy: blocked, onChange: setNewRepository, onAdd: addRepository })),
                config.role === 'uploader' ? h('div', { style: S.syncPathBlock, className: 'pw-sync-path-block pw-sync-sources' },
                  h('h3', { id: 'sync-sources-title', style: S.sectionTitle }, '会话来源'),
                  h('p', { style: S.syncPathDesc }, '上传时按会话的实际项目文件夹归档'),
                  config.categories?.length === 0 ? h('p', { style: S.syncPathDesc }, '此前设定的采集目录列表为空，当前不会上传会话') : null,
                  h(PathList, {
                    busy: blocked,
                    rows: config.sources.map((source, index) => ({
                      key: source.kind + ':' + source.path,
                      path: source.kind === 'dsh' ? 'DSH 会话记录' : source.path,
                      removeLabel: labels[source.kind] || source.path,
                      onRemove: () => save({ sources: config.sources.filter((_, position) => position !== index) }),
                    })),
                    empty: '尚未添加会话来源',
                  }),
                  h(AddRow, { value: newPath, placeholder: '填写会话目录', busy: blocked, onChange: setNewPath, onAdd: addSource }),
                  !config.sources.some(source => source.kind === 'dsh') ? h('button', { type: 'button', style: S.textButton, disabled: blocked,
                    onClick: () => save({ sources: [...config.sources, { kind: 'dsh', path: '', enabled: true }] }) }, '添加 DSH 会话来源') : null,
                ) : null)),
            }),
          ),
        ))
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
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'session-sync' }, () => h(SessionSyncPanel)))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 30, label: '归档' }, () => null))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: 'session-sync', order: 50, label: '会话' }, () => null))
      },
    }
  },
})
