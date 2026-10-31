window.__ModuleLoader__.load({
  id: '@local/plugin-archive',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const PANEL_KEY = 'archive'
    const STATUS_URL = '/archive/status'
    const RUN_URL = '/archive/run'
    const ASSIGN_URL = '/archive/assign'
    const SCHEDULE_URL = '/archive/schedule'
    const CONFIG_URL = '/archive/config'
    const PROJECT_URL = '/archive/project'

    const C = {
      base: 'var(--dsw-alias-bg-base, #ffffff)',
      layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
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
        if (!res.ok) return { ok: false, error: 'http-' + res.status }
        return await res.json()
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
      if (groups.notice.length > 0) rows.push(h('div', { key: 'notice', style: S.issues }, '· 提示：' + issueText(groups.notice)))
      if (groups.warn.length > 0) rows.push(h('div', { key: 'warn', style: { ...S.issues, color: C.warn } }, '· 注意：' + issueText(groups.warn)))
      if (groups.error.length > 0) rows.push(h('div', { key: 'error', style: { ...S.issues, color: C.err } }, '· 失败：' + issueText(groups.error)))
      return h('div', null, rows)
    }

    function Section(props) {
      return h(
        'section',
        { style: S.section, className: 'pw-panel-section' },
        h(
          'div',
          { style: S.head },
          h(
            'div',
            { style: S.headText },
            h('div', { style: S.sectionTitle }, props.title, props.badge ? h('span', { style: S.badge }, props.badge) : null, props.extra ? h('span', { style: { marginLeft: 4, display: 'inline-flex' } }, props.extra) : null),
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
          'aria-label': '定时归档',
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
            flex: '0 0 auto',
          },
        },
        h('span', {
          style: {
            width: 18,
            height: 18,
            borderRadius: '50%',
            background: '#fff',
            transform: on ? 'translateX(16px)' : 'translateX(0)',
            transition: 'transform 140ms ease',
            boxShadow: '0 1px 2px rgba(0,0,0,0.18)',
          },
        }),
      )
    }

    function PathList(props) {
      const { rows, empty, onRemove, removable } = props
      if (rows.length === 0) return h('div', { style: S.empty }, empty)
      return h(
        'div',
        { style: S.list, className: 'pw-path-list' },
        rows.map((row) =>
          h(
            'div',
            { key: row.path, style: S.pathField, className: 'pw-path-field pw-panel-path' },
            h('span', { style: S.fieldPath }, row.path),
            removable === false
              ? null
              : h('button', { type: 'button', className: 'pw-path-remove', style: { ...S.fieldAction, color: C.err }, 'aria-label': '移除', onClick: () => onRemove(row) }, '移除'),
          ),
        ),
      )
    }

    function AddRow(props) {
      const disabled = !props.value.trim() || props.busy
      return h(
        'div',
        { style: { ...S.pathField, marginTop: 8 }, className: 'pw-path-field pw-path-add' },
        h('input', {
          type: 'text',
          value: props.value,
          placeholder: props.placeholder,
          'aria-label': props.placeholder,
          spellCheck: false,
          onChange: (event) => props.onChange(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !disabled) props.onAdd()
          },
          style: S.pathInput,
        }),
        h('button', {
          type: 'button',
          className: 'pw-path-add-button',
          'aria-label': '添加',
          style: { ...S.fieldAction, color: C.brand, opacity: disabled ? 0.45 : 1, cursor: disabled ? 'default' : 'pointer' },
          disabled,
          onClick: props.onAdd,
        }, '添加'),
      )
    }

    function Workbench() {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(null)
      const [newRoot, setNewRoot] = useState('')
      const [newSource, setNewSource] = useState('')
      const [menuKey, setMenuKey] = useState(null)
      const [creatingFor, setCreatingFor] = useState(null)
      const [creatingName, setCreatingName] = useState('')
      const [creatingStandalone, setCreatingStandalone] = useState(false)

      const load = useCallback(async () => {
        const result = await callJson(STATUS_URL)
        if (!result.ok) {
          setNote({ tone: 'err', text: '读取状态失败：' + (result.error || '') })
          return
        }
        setStatus(result)
      }, [])

      useEffect(() => {
        load()
        const timer = window.setInterval(load, 20000)
        return () => window.clearInterval(timer)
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
        setNote({ tone: 'info', text: '正在扫描来源文件夹并归档…' })
        const result = await callJson(RUN_URL, pointsTo({ trigger: 'manual' }))
        setBusy('')
        if (!result.ok) {
          const friendly = result.error === 'busy'
            ? '归档任务正在进行，请稍后重试。'
            : result.message || '归档失败：' + (result.error || '')
          setNote({ tone: result.error === 'busy' || result.message ? 'warn' : 'err', text: friendly })
          await load()
          return
        }
        const stats = (result.run && result.run.stats) || {}
        const parts = [
          '新增 ' + (stats.added || 0),
          '更新 ' + (stats.updated || 0),
          '重复 ' + (stats.duplicates || 0),
          stats.mirrored ? '同步副本 ' + stats.mirrored : null,
          '失败 ' + (stats.failed || 0),
        ].filter(Boolean)
        setNote({ tone: stats.failed ? 'warn' : 'ok', text: '归档结束：' + parts.join(' · ') })
        await load()
      }, [load])

      const toggleSchedule = useCallback(async () => {
        if (!status) return
        const next = !status.schedule.enabled
        setBusy('schedule')
        const result = await callJson(SCHEDULE_URL, pointsTo({ enabled: next }))
        setBusy('')
        if (!result.ok) {
          setNote({ tone: 'err', text: '定时设置失败：' + (result.error || '') })
          return
        }
        setNote({ tone: 'ok', text: next ? '已开启定时归档' : '已关闭定时归档' })
        await load()
      }, [status, load])

      const setTime = useCallback(async (event) => {
        const value = event.target.value
        if (!/^\d{2}:\d{2}$/.test(value)) return
        setBusy('schedule')
        const result = await callJson(SCHEDULE_URL, pointsTo({ time: value }))
        setBusy('')
        if (!result.ok) {
          setNote({ tone: 'err', text: '定时设置失败：' + (result.error || '') })
          return
        }
        await load()
      }, [load])

      const saveConfig = useCallback(async (patch) => {
        setBusy('config')
        const result = await callJson(CONFIG_URL, pointsTo(patch))
        setBusy('')
        if (!result.ok) {
          setNote({ tone: 'err', text: '保存失败：' + (result.error || '') })
          return false
        }
        setStatus(result)
        setNote({ tone: 'ok', text: '文件夹设置已保存' })
        return true
      }, [])

      const assign = useCallback(async (key, projectId) => {
        if (!projectId) return
        setBusy(key)
        const result = await callJson(ASSIGN_URL, pointsTo({ key, projectId }))
        setBusy('')
        if (!result.ok) {
          setNote({ tone: 'err', text: '分类失败：' + (result.error || '') })
          return
        }
        setNote({ tone: 'ok', text: '已归入「' + result.project + '」' })
        await load()
      }, [load])

      const roots = (status && status.roots) || []
      const sources = (status && status.sources) || []
      const projects = (status && status.projectsConfigured) || []
      const projectCounts = new Map(((status && status.projects) || []).map((item) => [item.id, item.files]))
      const pending = (status && status.pending) || []
      const last = status && status.lastRun
      const stats = (last && last.stats) || {}
      const schedule = (status && status.schedule) || { enabled: false, time: '18:30' }

      const createProject = useCallback(async (name) => {
        const value = String(name || '').trim()
        if (!value) return null
        setBusy('project')
        const result = await callJson(PROJECT_URL, pointsTo({ name: value }))
        setBusy('')
        if (!result.ok) {
          const text = result.error === 'exists' ? '已存在同名文件夹' : result.error === 'reserved-name' ? '该名称由系统保留，请使用其他名称' : result.error === 'bad-name' ? '文件夹名称无效，请重新输入' : result.error
          setNote({ tone: 'err', text: '新建文件夹失败：' + text })
          return null
        }
        setNote({ tone: 'ok', text: '已新建「' + result.project.name + '」' })
        await load()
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
        const ok = await saveConfig({ roots: [...roots.map((item) => item.path), value] })
        if (ok) setNewRoot('')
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
        const ok = await saveConfig({ sources: payload })
        if (ok) setNewSource('')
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
        { style: S.root, className: 'pw-arc' },
        h('style', null, [
              '.pw-arc *{box-sizing:border-box}',
              '.pw-arc button,.pw-arc input,.pw-arc summary{transition:background .15s,border-color .15s,box-shadow .15s}',
              '.pw-arc button:focus-visible,.pw-arc summary:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:3px}',
              '.pw-arc input:focus-visible{outline:none}',
              '.pw-arc button:disabled{opacity:.45;cursor:default}',
              '.pw-arc .pw-panel-stats>span{min-width:96px;flex:1;padding:12px 16px;background:' + C.layer1 + ';border-radius:8px}',
              '.pw-arc details[open]>summary{color:' + C.text + '}',
              '@container (max-width:600px){.pw-arc .pw-panel-shell{padding:24px 16px 40px!important}.pw-arc .pw-panel-section{padding:18px!important}.pw-arc .pw-panel-path{gap:8px}.pw-arc .pw-report-toolbar{gap:14px!important}.pw-arc .pw-report-file{flex-wrap:wrap}.pw-arc .pw-report-file>span[title]{flex-basis:70%}}',

          '.pw-arc .pw-path-remove{opacity:0;pointer-events:none}',
          '.pw-arc .pw-path-add:focus-within{box-shadow:inset 0 0 0 1px ' + C.border + '}',
          '.pw-arc .pw-path-add-button:focus-visible{outline:none;box-shadow:inset 0 0 0 1px ' + C.border + '}',
          '.pw-arc .pw-path-field:hover .pw-path-remove,.pw-arc .pw-path-field:focus-within .pw-path-remove{opacity:1;pointer-events:auto}',
          '.pw-arc .pw-path-field button:hover:not(:disabled){background:' + C.base + '}',
          '.pw-arc .pw-path-list>.pw-path-field{position:relative}',
          '.pw-arc .pw-path-list>.pw-path-field+.pw-path-field::before{content:"";position:absolute;left:0;right:0;top:-8px;border-top:1px dashed ' + C.border + ';pointer-events:none}',
          '@media(hover:none){.pw-arc .pw-path-remove{opacity:1;pointer-events:auto}}',
          '.pw-arc button{font-family:inherit}',
          '.pw-arc button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}',
          '.pw-arc-ghost:hover{background:var(--dsw-alias-bg-layer-1,#f7f8fa);border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.16))}',
          '.pw-arc-remove{color:var(--dsw-alias-label-secondary,#6b7280);border-color:transparent;background:transparent}',
          '.pw-arc-remove:hover{color:var(--dsw-alias-state-error-primary,#ef4444);border-color:var(--dsw-alias-state-error-primary,#ef4444);background:var(--dsw-alias-bg-layer-1,#f7f8fa)}',
          '.pw-arc-menu-item:hover{background:var(--dsw-alias-bg-layer-1,#f7f8fa)}',
          '.pw-arc-add:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}',
        ].join('')),
        h(
          'div',
          { style: S.shell, className: 'pw-panel-shell' },
          h(
            'header',
            { style: S.header },
            h('div', { style: S.headerTop },
              h('div', null,
                h('div', { style: S.title }, '文档归档'),
                h('div', { style: S.subtitle }, '从来源文件夹收集文档并按项目归档'),
              ),
              h('button', { type: 'button', style: S.primary, disabled: busy === 'run', onClick: run }, busy === 'run' ? '归档中…' : '立即归档'),
            ),
            h('div', { style: S.metaLine }, metaLine),
          ),

          note
            ? h('div', {
                role: 'status', 'aria-live': 'polite',
                style: {
                  ...S.note,
                  color: note.tone === 'err' ? C.err : note.tone === 'warn' ? C.warn : note.tone === 'ok' ? C.ok : C.dim,
                  borderColor: note.tone === 'err' ? C.err : note.tone === 'warn' ? C.warn : C.border,
                },
              }, note.text)
            : null,

          h(Section, {
            title: '定时归档',
            desc: schedule.enabled && schedule.nextRunAt ? '系统将在 ' + when(schedule.nextRunAt) + ' 自动归档' : '开启后会每天在设定时间自动归档',
            tools: [
              h('input', {
                key: 'time',
                type: 'time',
                value: schedule.time,
                disabled: busy === 'schedule',
                onChange: setTime,
                style: S.time,
                'aria-label': '每天归档时间',
              }),
              h(Switch, { key: 'switch', checked: schedule.enabled, disabled: busy === 'schedule', onChange: toggleSchedule }),
            ],
          }),

          h(Section, {
            title: '最近归档',
            desc: last
              ? when(last.finishedAt) + ' 的归档任务耗时 ' + (last.durationMs || 0) + ' ms 并' + ({ succeeded: '成功完成', partial: '部分完成', failed: '执行失败' }[last.status] || '执行结束')
              : '暂无归档记录',
            body: last
              ? h(
                  'div',
                  null,
                  h('div', { style: S.statLine, className: 'pw-panel-stats' },
                    h('span', null, '扫描 ', h('b', { style: S.num }, String(stats.scanned || 0))),
                    h('span', null, '新增 ', h('b', { style: S.num }, String(stats.added || 0))),
                    h('span', null, '更新 ', h('b', { style: S.num }, String(stats.updated || 0))),
                    h('span', null, '重复 ', h('b', { style: S.num }, String(stats.duplicates || 0))),
                    h('span', null, '失败 ', h('b', { style: { ...S.num, color: stats.failed ? C.err : C.text } }, String(stats.failed || 0))),
                  ),
                  issueLines(last.errors),
                )
              : null,
          }),

          h(Section, {
            title: '待分类文件',
            badge: status && status.pendingCount ? String(status.pendingCount) : null,
            desc: status && status.pendingCount ? '选择项目文件夹即可完成这些文件的分类' : null,
            tools: h(
              'button',
              {
                type: 'button',
                className: 'pw-arc-add',
                style: S.iconButton,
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
                        h('button', { type: 'button', className: 'pw-arc-ghost', style: { ...S.ghost, opacity: busy === 'project' ? 0.6 : 1 }, disabled: busy === 'project', onClick: addStandalone }, '创建'),
                        h('button', { type: 'button', className: 'pw-arc-ghost', style: S.ghost, onClick: () => setCreatingStandalone(false) }, '取消'),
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
                              disabled: busy === item.key,
                              onClick: () => setMenuKey(menuKey === item.key ? null : item.key),
                            },
                            h('span', null, busy === item.key ? '分类中…' : '选择文件夹'),
                            h('span', { style: S.chevron }, '▾'),
                          ),
                          menuKey === item.key
                            ? h(
                                'div',
                                { style: S.menu },
                                projects.map((project) =>
                                  h(
                                    'button',
                                    {
                                      key: project.id,
                                      type: 'button',
                                      className: 'pw-arc-menu-item',
                                      style: S.menuItem,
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
                            h('button', { type: 'button', className: 'pw-arc-ghost', style: { ...S.ghost, opacity: busy === 'project' ? 0.6 : 1 }, disabled: busy === 'project', onClick: confirmNewProject }, '创建并分类'),
                            h('button', { type: 'button', className: 'pw-arc-ghost', style: S.ghost, onClick: () => setCreatingFor(null) }, '取消'),
                          )
                        : null,
                    ),
                  ),
                )
              : h('div', { style: S.empty }, !status ? '正在读取待分类文件…' : '暂无待分类文件'),
          }),

          h('details', { style: S.settings },
            h('summary', { style: S.settingsSummary }, '来源与存储设置'),
            h(Section, {
              title: '来源文件夹',
              desc: '将这些文件夹中最近 ' + ((status && status.windowDays) || 31) + ' 天内的文件复制到归档目录',
              body: h(
                'div',
                null,
                h(PathList, {
                  rows: sources.map((item) => ({
                    path: item.path,
                    readable: item.readable,
                    meta: item.readable ? '已归档 ' + item.files + ' 份' : '无法访问',
                  })),
                  empty: '尚未添加来源文件夹',
                  onRemove: removeSource,
                }),
                h(AddRow, {
                  value: newSource,
                  placeholder: 'D:\\某个文件夹',
                  busy: busy === 'config',
                  onChange: setNewSource,
                  onAdd: addSource,
                }),
              ),
            }),

            h(Section, {
              title: '归档保存位置',
              desc: '归档文档以首个文件夹为主要保存位置并同步到其余文件夹',
              body: h(
                'div',
                null,
                h(PathList, {
                  rows: roots.map((item) => ({
                    path: item.path,
                    readable: item.readable,
                    tag: item.primary ? '主要位置' : '同步副本',
                    meta: item.readable ? item.files + ' 份文档' : '无法访问',
                  })),
                  empty: '尚未设置归档保存位置',
                  onRemove: removeRoot,
                }),
                h(AddRow, {
                  value: newRoot,
                  placeholder: 'E:\\备份\\文档库',
                  busy: busy === 'config',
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
      pathField: { display: 'flex', alignItems: 'center', gap: 12, minHeight: 42, padding: '6px 8px 6px 12px', borderRadius: 8, background: C.layer1 },
      fieldPath: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: 22 + 'px', color: C.text, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', overflowWrap: 'anywhere' },
      fieldAction: { width: 56, height: 30, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, border: '1px solid ' + C.border, borderRadius: 6, background: C.base, color: C.dim, fontSize: 12, fontFamily: 'inherit', lineHeight: '20px', cursor: 'pointer', flex: '0 0 auto' },
      pathInput: { flex: 1, minWidth: 0, border: 'none', background: 'transparent', color: C.text, padding: 0, height: 26, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', boxSizing: 'border-box' },
      subtitle: { marginTop: 8, fontSize: 12, color: C.dim, lineHeight: 1.8 },
      headerTop: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, flexWrap: 'wrap' },
      settings: { marginTop: 28 },
      settingsSummary: { cursor: 'pointer', fontSize: 13, fontWeight: 550, color: C.dim, padding: '4px 0 18px', userSelect: 'none' },
      root: { height: '100%', overflow: 'auto', background: C.layer1, color: C.text, fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5, containerType: 'inline-size' },
      shell: { maxWidth: 1040, margin: '0 auto', padding: '36px 36px 64px', boxSizing: 'border-box', width: '100%' },
      header: { paddingBottom: 24 },
      title: { fontSize: 26, fontWeight: 650, letterSpacing: '-0.04em', lineHeight: 1.3 },
      sectionTitle: { fontSize: 14, fontWeight: 600, lineHeight: '24px', display: 'flex', alignItems: 'center' },
      metaLine: { marginTop: 8, fontSize: 12, color: C.dim },
      note: { fontSize: 12, border: '1px solid', borderRadius: 10, padding: '12px 16px', marginBottom: 16, background: C.base, overflowWrap: 'anywhere' },
      section: { padding: 24, marginBottom: 16, border: '1px solid ' + C.border, borderRadius: 14, background: C.base, minWidth: 0 },
      head: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' },
      headText: { flex: '1 1 200px', minWidth: 0 },
      badge: { minWidth: 18, height: 18, padding: '0 6px', borderRadius: 999, background: C.warn, color: '#fff', fontSize: 11, lineHeight: '18px', textAlign: 'center', fontWeight: 500, marginLeft: 8 },
      desc: { marginTop: 4, fontSize: 12, color: C.dim, lineHeight: 1.8, maxWidth: 640 },
      tools: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12, flex: '0 0 auto', flexWrap: 'wrap' },
      body: { marginTop: 18 },
      primary: { border: '1px solid ' + C.brand, background: C.brand, color: '#fff', borderRadius: 9, padding: '0 20px', height: 38, fontSize: 13, fontWeight: 550, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
      ghost: { border: '1px solid ' + C.borderStrong, background: C.base, color: C.text, borderRadius: 8, padding: '0 14px', height: 34, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
      time: { border: '1px solid ' + C.border, background: C.layer1, color: C.text, borderRadius: 8, padding: '0 10px', height: 34, fontSize: 13, fontFamily: 'inherit', boxSizing: 'border-box' },
      removeBtn: { height: 30, padding: '0 9px', borderRadius: 6, borderWidth: 1, borderStyle: 'solid', background: 'transparent', fontSize: 11, cursor: 'pointer', fontFamily: 'inherit', flex: '0 0 auto' },
      iconButton: { height: 32, padding: '0 12px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: '1px solid ' + C.borderStrong, background: C.base, color: C.dim, borderRadius: 8, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' },
      list: { display: 'flex', flexDirection: 'column', gap: 16 },
      row: { display: 'flex', alignItems: 'center', gap: 10, padding: '12px 0', borderBottom: '1px solid ' + C.border, flexWrap: 'wrap' },
      empty: { fontSize: 12, color: C.dim, padding: '18px 16px', background: C.layer1, border: '1px dashed ' + C.borderStrong, borderRadius: 8, lineHeight: 1.8 },
      dot: { width: 6, height: 6, borderRadius: '50%', flex: '0 0 auto' },
      path: { flex: '1 1 200px', minWidth: 0, fontSize: 13, fontWeight: 500, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' },
      meta: { fontSize: 11, color: C.dim, flex: '0 0 auto' },
      tag: { fontSize: 10, color: C.dim, background: C.layer1, border: '1px solid ' + C.border, borderRadius: 5, padding: '1px 6px', lineHeight: '18px', flex: '0 0 auto' },

      removeSpacer: { width: 58, flex: '0 0 auto' },
      createRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0 10px' },
      input: { flex: 1, minWidth: 0, border: '1px solid ' + C.border, background: C.base, color: C.text, borderRadius: 8, padding: '0 12px', height: 36, fontSize: 12, fontFamily: 'inherit', boxSizing: 'border-box' },
      pendingList: { marginTop: 4, borderTop: '1px solid ' + C.border },
      pendingItem: { borderBottom: '1px solid ' + C.border },
      pendingRow: { display: 'flex', alignItems: 'center', gap: 16, padding: '16px 0' },
      pendingMain: { flex: 1, minWidth: 0 },
      pendingName: { fontSize: 13, fontWeight: 500, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      pendingMeta: { marginTop: 3, fontSize: 11, color: C.faint },
      dropdown: { display: 'inline-flex', alignItems: 'center', gap: 6, height: 34, padding: '0 12px', border: '1px solid ' + C.border, background: C.base, color: C.text, borderRadius: 8, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit' },
      chevron: { fontSize: 10, color: C.faint, lineHeight: 1 },
      menu: { position: 'absolute', top: 40, right: 0, width: 216, maxHeight: 280, overflowY: 'auto', background: C.base, border: '1px solid ' + C.border, borderRadius: 10, boxShadow: '0 10px 30px rgba(0,0,0,0.14)', padding: 4, zIndex: 30, display: 'flex', flexDirection: 'column', gap: 1 },
      menuItem: { display: 'flex', alignItems: 'center', gap: 12, width: '100%', border: 'none', background: 'transparent', color: C.text, textAlign: 'left', padding: '7px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' },
      menuName: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      menuCount: { fontSize: 11, color: C.faint, flex: '0 0 auto' },
      menuDivider: { height: 1, background: C.border, margin: '4px 2px' },
      statLine: { display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12, color: C.dim, alignItems: 'stretch' },
      num: { display: 'block', fontSize: 25, fontWeight: 600, letterSpacing: '-0.04em', color: C.text, marginTop: 4, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums' },
      issues: { marginTop: 6, fontSize: 11, color: C.faint, lineHeight: 1.7 },
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
      },
    }
  },
})
