window.__ModuleLoader__.load({
  id: '@local/plugin-evolution',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PANEL_KEY = 'evolution'
    const STATUS_URL = '/evolution/status'
    const SCAN_URL = '/evolution/scan'
    const PLAN_URL = '/evolution/plan'
    const ATTEMPT_URL = '/evolution/attempt'
    const VERIFY_URL = '/evolution/verify'
    const RELEASE_URL = '/evolution/release'

    const { C, styles: BASE_STYLES, css: BASE_CSS, Section, Notice } = createPanelUI(React)

    const STATUS_LABEL = { todo: '待处理', planned: '已出方案', attempting: '尝试中', blocked: '需人工', done: '已完成', removed: '已移除' }
    const STATUS_COLOR = { todo: C.dim, planned: C.brand, attempting: C.warn, blocked: C.err, done: C.ok, removed: C.dim }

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

    function Workbench() {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')
      const [filter, setFilter] = useState('active')
      const [draft, setDraft] = useState(null)
      const [recordError, setRecordError] = useState('')
      const writing = useRef(false)
      const recordTrigger = useRef(null)
      const scanButton = useRef(null)
      const loadSequence = useRef(0)
      const [tone, setTone] = useState('ok')
      const showMessage = (text, error = false) => { setTone(error ? 'err' : 'ok'); setMessage(text) }

      const load = useCallback(async () => {
        const sequence = ++loadSequence.current
        const result = await callJson(STATUS_URL)
        if (sequence !== loadSequence.current) return
        if (!result.ok) {
          showMessage('读取失败：' + (result.error || '') + '，请重试读取事项。', true)
          return
        }
        setStatus(result)
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const scan = useCallback(async () => {
        setBusy('scan')
        const result = await callJson(SCAN_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        setBusy('')
        if (!result.ok) {
          showMessage('读取事项失败：' + (result.error || ''), true)
          return
        }
        showMessage('新增 ' + result.added + ' 条，更新 ' + result.updated + ' 条，共 ' + result.total + ' 条')
        await load()
      }, [load])

      const verify = useCallback(async () => {
        setBusy('verify')
        setMessage('正在验证插件包…')
        const result = await callJson(VERIFY_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
        setBusy('')
        if (result && typeof result.total === 'number') {
          setTone(result.ok ? 'ok' : 'err')
          setMessage(
            result.ok
              ? '验证通过：' + result.total + ' 项'
              : '验证失败：' + result.failed + ' 项未通过 / 共 ' + result.total + ' 项',
          )
        } else {
          showMessage('验证未能运行：' + ((result && (result.error || result.message)) || 'unknown'), true)
        }
      }, [])

      const makePlan = useCallback(
        async (item) => {
          setBusy(item.id)
          const result = await callJson(PLAN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id }),
          })
          setBusy('')
          showMessage(result.ok ? '方案已写入：' + result.planPath : '生成方案失败：' + (result.error || ''), !result.ok)
          await load()
        },
        [load],
      )

      const releaseItem = useCallback(
        async (item) => {
          setBusy(item.id)
          setMessage('正在生成发布记录…')
          const result = await callJson(RELEASE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id }),
          })
          setBusy('')
          if (!result.ok) {
            setTone('err')
            setMessage(
              result.error === 'no-successful-attempt'
                ? '还没有成功记录，先点「记录成功」再生成发布记录'
                : '生成发布记录失败：' + (result.error || ''),
            )
            return
          }
          setTone('ok')
          setMessage('发布记录已生成：' + result.manifestPath + '（宿主 ' + (result.manifest && result.manifest.host ? result.manifest.host.desktopVersion : '?') + '）')
          await load()
        },
        [load],
      )

      const closeRecord = () => {
        setDraft(null)
        setRecordError('')
        requestAnimationFrame(() => {
          const trigger = recordTrigger.current
          const target = trigger?.isConnected && !trigger.disabled ? trigger : scanButton.current
          target?.focus({ preventScroll: true })
        })
      }

      const record = async (event) => {
        event.preventDefault()
        if (!draft || writing.current) return
        writing.current = true
        setBusy(draft.id)
        setRecordError('')
        try {
          const result = await callJson(ATTEMPT_URL, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: draft.id, outcome: draft.outcome, note: draft.note }),
          })
          if (!result.ok) {
            setRecordError(result.error === 'attempts-exhausted' ? '失败次数已达上限，请人工处理；本次输入已保留。' : '记录失败：' + (result.error || '') + '，可以重试。')
            return
          }
          showMessage('已记录' + (draft.outcome === 'success' ? '成功' : '失败'))
          await load()
          closeRecord()
        } finally {
          writing.current = false
          setBusy('')
        }
      }

      const counts = (status && status.counts) || {}
      const items = (status && status.items) || []

      const visible = items.filter(item => filter === 'all' || (filter === 'active' ? ['todo', 'planned', 'attempting'].includes(item.status) : item.status === filter))
      const filters = [
        { key: 'active', label: '待推进', count: items.filter(item => ['todo', 'planned', 'attempting'].includes(item.status)).length },
        { key: 'blocked', label: '需人工', count: counts.blocked || 0 },
        { key: 'done', label: '已完成', count: counts.done || 0 },
        { key: 'all', label: '全部', count: items.length },
      ]
      // 提交后条目可能离开当前筛选，此时焦点回到始终存在的读取入口。
      return h('div', { style: S.root, className: 'pw-panel pw-evo' },
        h('style', null, BASE_CSS + EVO_CSS),
        h('div', { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '自进化'),
              h('button', { type: 'button', ref: scanButton, style: S.primary, disabled: Boolean(busy) || Boolean(draft), onClick: scan }, busy === 'scan' ? '读取中…' : '读取事项')),
            h('div', { style: S.subtitle }, '整理优化需求，跟进方案与尝试结果')),
          h(Notice, { note: message ? { tone, text: message } : null }),
          h('div', { role: 'group', 'aria-label': '事项状态', style: S.filterBar }, filters.map(item =>
            h('button', { key: item.key, type: 'button', style: { ...S.filter, ...(filter === item.key ? S.filterOn : {}) },
              'aria-pressed': filter === item.key, disabled: Boolean(busy) || Boolean(draft),
              onClick: () => setFilter(item.key) }, item.label, h('span', { style: S.count }, item.count)))),
          h(Section, { title: '事项', badge: String(visible.length), body:
            !status ? h('div', { style: S.empty, role: 'status' }, tone === 'err' ? '事项尚未读取成功，请重试读取。' : '正在读取事项…') : !visible.length
              ? h('div', { style: S.empty }, items.length ? '这个状态下没有事项，可切换到其他状态查看。' : '在下方输入文件中填写需求或问题，再点「读取事项」。')
              : h('div', { style: S.items }, visible.map(item => {
                const attempts = item.attempts || []
                const exhausted = attempts.filter(attempt => attempt.outcome === 'failure').length >= (status.maxAttempts || 2)
                const editing = draft?.id === item.id
                const inactive = Boolean(busy) || Boolean(draft)
                return h('article', { key: item.id, style: S.item },
                  h('div', { style: S.itemHead },
                    h('span', { style: S.source }, item.source === 'requirement' ? '需求' : '问题'),
                    h('h3', { style: S.itemTitle }, item.title),
                    h('span', { style: { ...S.badge, color: STATUS_COLOR[item.status] || C.dim } }, STATUS_LABEL[item.status] || item.status)),
                  item.body ? h('details', { style: S.detail }, h('summary', { style: S.detailSummary }, '查看事项内容'), h('div', { style: S.itemBody }, item.body)) : null,
                  item.planPath ? h('div', { style: S.path }, '方案：', item.planPath) : null,
                  h('div', { style: S.itemFoot },
                    h('span', { style: S.meta }, exhausted ? '失败次数已达上限；人工解决后仍可记录成功' : '失败 ' + attempts.filter(attempt => attempt.outcome === 'failure').length + ' / ' + (status.maxAttempts || 2) + ' 次'),
                    h('div', { style: S.actions },
                      h('button', { type: 'button', style: S.ghost, disabled: inactive, onClick: () => makePlan(item) }, item.planPath ? '更新方案' : '生成方案'),
                      ...['success', 'failure'].map(outcome => h('button', { key: outcome, type: 'button', style: S.ghost,
                        disabled: inactive || (exhausted && outcome === 'failure') || item.status === 'done', onClick: event => {
                          recordTrigger.current = event.currentTarget
                          setRecordError('')
                          setDraft({ id: item.id, outcome, note: '' })
                        } }, outcome === 'success' ? '记录成功' : '记录失败')),
                      h('button', { type: 'button', style: S.ghost, disabled: inactive || !attempts.some(attempt => attempt.outcome === 'success'), onClick: () => releaseItem(item) }, '生成发布记录'))),
                  editing ? h('form', { style: S.composer, onSubmit: record, 'aria-label': '记录尝试结果' },
                    h('label', { htmlFor: 'evolution-attempt-note', style: S.sectionTitle }, draft.outcome === 'success' ? '成功结果与验证依据' : '失败原因与证据位置'),
                    h('textarea', { id: 'evolution-attempt-note', autoFocus: true, rows: 4, maxLength: 1000, style: S.textarea, value: draft.note, disabled: Boolean(busy),
                      onChange: event => setDraft({ ...draft, note: event.target.value }),
                      onKeyDown: event => {
                        if (event.key === 'Escape' && !busy) { event.preventDefault(); closeRecord() }
                      } }),
                    recordError ? h('div', { role: 'alert', style: S.issues }, recordError) : null,
                    h('div', { style: S.actions },
                      h('button', { type: 'button', style: S.ghost, disabled: Boolean(busy), onClick: closeRecord }, '取消记录'),
                      h('button', { type: 'submit', style: S.primary, disabled: Boolean(busy) }, busy ? '保存中…' : '保存记录'))) : null)
              })) }),
          h(Section, { title: '输入与检查', tools: h('button', { type: 'button', style: S.ghost, disabled: Boolean(busy) || Boolean(draft), onClick: verify }, busy === 'verify' ? '验证中…' : '验证插件包'),
            body: h('div', null,
              ((status && status.inputs) || []).map(input => h('div', { key: input.file, style: S.inputFile },
                h('strong', { style: { fontWeight: 500 } }, input.file), h('span', { style: S.path }, input.path))),
              h('div', { style: { ...S.meta, marginTop: 12 } }, '修改输入文件后读取事项。这里只生成方案、记录结果与发布记录；代码修改和实际发布由你另行执行。')) }),
        ))
    }

    const S = {
      ...BASE_STYLES,
      filterBar: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 20 },
      filter: { ...BASE_STYLES.ghost, borderColor: 'transparent', background: 'transparent', display: 'inline-flex', alignItems: 'center', gap: 8 },
      filterOn: { background: C.base, borderColor: C.border, fontWeight: 600 },
      count: { fontSize: 12, color: C.dim, fontVariantNumeric: 'tabular-nums' },
      items: { display: 'grid', gap: 20 },
      item: { minWidth: 0 },
      itemHead: { display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' },
      source: { fontSize: 12, color: C.dim },
      itemTitle: { margin: 0, fontSize: 15, fontWeight: 600, flex: '1 1 160px', overflowWrap: 'anywhere' },
      badge: { fontSize: 12, fontWeight: 500 },
      detail: { margin: '12px 0' },
      detailSummary: { fontSize: 12, color: C.dim, cursor: 'pointer', width: 'fit-content' },
      itemBody: { fontSize: 13, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', padding: '12px 0' },
      itemFoot: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12, marginTop: 12 },
      actions: { display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' },
      meta: { fontSize: 12, color: C.dim, lineHeight: 1.8 },
      path: { fontSize: 12, color: C.dim, lineHeight: 1.8, overflowWrap: 'anywhere', fontFamily: 'ui-monospace, Consolas, monospace' },
      inputFile: { display: 'grid', gap: 4, padding: '8px 0', fontSize: 13 },
      composer: { marginTop: 16, padding: 16, background: C.layer1, borderRadius: 10, display: 'grid', gap: 12 },
      textarea: { width: '100%', minWidth: 0, border: '1px solid ' + C.borderStrong, borderRadius: 8, background: C.base, color: C.text, padding: 12, fontSize: 13, lineHeight: 1.7, resize: 'vertical' },
    }
    const EVO_CSS = '.pw-evo article+article{border-top:1px solid ' + C.border + ';padding-top:20px}'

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
        ok: 'var(--dsw-alias-state-success-primary, #16804a)',
        warn: 'var(--dsw-alias-state-warn-primary, #946200)',
        err: 'var(--dsw-alias-state-error-primary, #c53639)',
      }
      const mono = 'ui-monospace, SFMono-Regular, Consolas, monospace'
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
        '.pw-panel textarea:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
        '.pw-panel button:not(:disabled):hover{filter:brightness(.97)}',
        '@media(prefers-reduced-motion:reduce){.pw-panel *{transition:none!important;scroll-behavior:auto!important}}',
        '.pw-panel button,.pw-panel input,.pw-panel select,.pw-panel summary{transition:background .15s,border-color .15s}',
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
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 60, label: '自进化' }, () => null))
      },
    }
  },
})
