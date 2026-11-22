window.__ModuleLoader__.load({
  id: '@local/plugin-session-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PANEL_KEY = 'session-sync'
    const STATUS_URL = '/session-sync/status'
    const CONFIG_URL = '/session-sync/config'
    const RUN_URL = '/session-sync/run'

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

    const S = {
      ...BASE_STYLES,
      syncForm: { display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 880 },
      syncField: { display: 'grid', gridTemplateColumns: '96px minmax(0, 1fr)', alignItems: 'center', columnGap: 20, rowGap: 8, minWidth: 0 },
      syncLabel: { fontSize: 13, fontWeight: 500, color: C.dim, lineHeight: '22px' },
      syncPaths: { display: 'grid', gap: 28, marginTop: 28, paddingTop: 20, borderTop: '1px solid ' + C.border, maxWidth: 880 },
      syncPathBlock: { display: 'grid', gap: 8, minWidth: 0 },
      syncPathDesc: { margin: 0, fontSize: 12, color: C.dim, lineHeight: 1.8 },
      textButton: { justifySelf: 'start', border: 0, background: 'transparent', color: C.brand, padding: 0, minHeight: 28, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer' },
    }

    const SYNC_RULES = [
      '.pw-sync[data-saving-paths="1"] .pw-path-add-row:has(input:not(:placeholder-shown)) .pw-path-add-button:disabled,.pw-sync[data-saving-paths="1"] .pw-path-row:is(:hover,:focus-within) .pw-path-remove:disabled{opacity:1}',
      '@container (max-width:520px){.pw-sync .pw-sync-field{grid-template-columns:minmax(0,1fr)!important;row-gap:6px!important}.pw-sync .pw-sync-form{gap:16px!important}}',
    ].join('\n')

    // 面板打开前就预取一次状态，之后再进来直接用缓存渲染，不再闪“正在读取”。
    let sessionSyncWarm = null
    const sessionSyncWarmPromise = callJson(STATUS_URL).then((result) => {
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
        const next = await callJson(STATUS_URL)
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
          const result = await callJson(CONFIG_URL, pointsTo(patch))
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
          const result = await callJson(RUN_URL, pointsTo())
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
      if (!state) return h('div', { style: S.root, className: 'pw-panel pw-sync' },
        h('style', null, BASE_CSS + SYNC_RULES),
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
      return h('div', { style: S.root, className: 'pw-panel pw-sync', 'data-saving-paths': busy === 'config' ? '1' : undefined },
        h('style', null, BASE_CSS + SYNC_RULES),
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
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(SessionSyncPanel)))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 50, label: '会话' }, () => null))
      },
    }
  },
})
