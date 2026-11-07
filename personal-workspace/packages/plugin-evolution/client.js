window.__ModuleLoader__.load({
  id: '@local/plugin-evolution',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const PANEL_KEY = 'evolution'
    const STATUS_URL = '/evolution/status'
    const SCAN_URL = '/evolution/scan'
    const PLAN_URL = '/evolution/plan'
    const ATTEMPT_URL = '/evolution/attempt'
    const VERIFY_URL = '/evolution/verify'
    const RELEASE_URL = '/evolution/release'

    const C = {
      base: 'var(--dsw-alias-bg-base, #ffffff)',
      layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
      border: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(0,0,0,0.16))',
      text: 'var(--dsw-alias-label-primary, #111827)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
      ok: 'var(--dsw-alias-state-success-primary, #10b981)',
      warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
      err: 'var(--dsw-alias-state-error-primary, #ef4444)',
    }

    const STATUS_LABEL = { todo: '待处理', planned: '已出方案', attempting: '尝试中', blocked: '需人工', done: '已完成', removed: '已移除' }
    const STATUS_COLOR = { todo: C.dim, planned: C.brand, attempting: C.warn, blocked: C.err, done: C.ok, removed: C.dim }

    async function callJson(url, init) {
      try {
        const res = await fetch(url, init)
        if (!res.ok) return { ok: false, error: 'http-' + res.status }
        return await res.json()
      } catch (error) {
        return { ok: false, error: 'network', message: String((error && error.message) || error) }
      }
    }

    function Workbench() {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')

      const load = useCallback(async () => {
        const result = await callJson(STATUS_URL)
        if (!result.ok) {
          setMessage('读取失败：' + (result.error || ''))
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
          setMessage('扫描失败：' + (result.error || ''))
          return
        }
        setMessage('新增 ' + result.added + ' 条，更新 ' + result.updated + ' 条，共 ' + result.total + ' 条')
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
          setMessage(
            result.ok
              ? '验证通过：' + result.total + ' 项'
              : '验证失败：' + result.failed + ' 项未通过 / 共 ' + result.total + ' 项',
          )
        } else {
          setMessage('验证未能运行：' + ((result && (result.error || result.message)) || 'unknown'))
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
          setMessage(result.ok ? '方案已写入：' + result.planPath : '生成方案失败：' + (result.error || ''))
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
            setMessage(
              result.error === 'no-successful-attempt'
                ? '还没有成功记录，先点「记录成功」再生成发布记录'
                : '生成发布记录失败：' + (result.error || ''),
            )
            return
          }
          setMessage('发布记录已生成：' + result.manifestPath + '（宿主 ' + (result.manifest && result.manifest.host ? result.manifest.host.desktopVersion : '?') + '）')
          await load()
        },
        [load],
      )

      const record = useCallback(
        async (item, outcome) => {
          const note = window.prompt(outcome === 'success' ? '这次尝试做了什么、验证结果如何？' : '失败原因与证据位置？', '') || ''
          setBusy(item.id)
          const result = await callJson(ATTEMPT_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id, outcome, note }),
          })
          setBusy('')
          if (!result.ok) {
            setMessage(
              result.error === 'attempts-exhausted'
                ? '已经尝试 2 次仍失败，条目转为「需人工」，不再自动重试'
                : '记录失败：' + (result.error || ''),
            )
          } else {
            setMessage('已记录' + (outcome === 'success' ? '成功' : '失败') + '：' + item.title)
          }
          await load()
        },
        [load],
      )

      const counts = (status && status.counts) || {}
      const items = (status && status.items) || []

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          { style: S.header },
          h('strong', { style: { fontSize: 15, color: C.text, whiteSpace: 'nowrap' } }, '自进化'),
          h(
            'span',
            { style: { fontSize: 11, color: C.dim } },
            '待处理 ' + (counts.todo || 0) + ' · 已出方案 ' + (counts.planned || 0) + ' · 需人工 ' + (counts.blocked || 0) + ' · 完成 ' + (counts.done || 0),
          ),
          h(
            'div',
            { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
            h('button', { type: 'button', style: S.button, onClick: load, disabled: busy !== '' }, '刷新'),
            h('button', { type: 'button', style: S.button, onClick: verify, disabled: busy !== '' }, busy === 'verify' ? '验证中…' : '验证插件包'),
            h('button', { type: 'button', style: { ...S.button, ...S.primary }, onClick: scan, disabled: busy !== '' }, busy === 'scan' ? '读取中…' : '读取两个文件'),
          ),
        ),
        h(
          'div',
          { style: S.body },
          message ? h('div', { style: S.notice }, message) : null,
          h(
            'div',
            { style: S.card },
            h('div', { style: S.cardTitle }, '输入文件'),
            ((status && status.inputs) || []).map((input) =>
              h(
                'div',
                { key: input.file, style: S.row },
                h('span', { style: { fontSize: 12, color: C.text } }, input.file),
                h('span', { style: { fontSize: 11, color: C.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl' } }, input.path),
              ),
            ),
            h(
              'div',
              { style: S.meta },
              '程序只读这两个文件，绝不改写正文；状态、尝试次数、指纹都在 state/items.json。',
            ),
            h(
              'div',
              { style: { ...S.meta, color: C.warn } },
              '本版本不会自己改代码或发布：生成方案后，由受控的编码执行器执行，结果再记录回来。',
            ),
          ),
          h(
            'div',
            { style: { ...S.card, gridColumn: '1 / -1' } },
            h('div', { style: S.cardTitle }, '条目'),
            items.length === 0
              ? h('div', { style: { fontSize: 12, color: C.dim } }, '还没有条目。点右上角「读取两个文件」。')
              : items.map((item) =>
                  h(
                    'div',
                    { key: item.id, style: S.item },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      h('span', { style: { ...S.badge, borderColor: item.source === 'requirement' ? C.brand : C.warn, color: item.source === 'requirement' ? C.brand : C.warn } }, item.source === 'requirement' ? '需求' : '问题'),
                      h('span', { style: { fontSize: 13, fontWeight: 600, color: C.text, flex: 1, minWidth: 160 } }, item.title),
                      h('span', { style: { ...S.badge, borderColor: STATUS_COLOR[item.status], color: STATUS_COLOR[item.status] } }, STATUS_LABEL[item.status] || item.status),
                      h('span', { style: { fontSize: 11, color: C.dim } }, '尝试 ' + item.attempts.length + '/' + (status ? status.maxAttempts : 2)),
                    ),
                    item.body
                      ? h('div', { style: { fontSize: 11.5, color: C.dim, lineHeight: 1.7, marginTop: 6, whiteSpace: 'pre-wrap', maxHeight: 90, overflow: 'hidden' } }, item.body)
                      : null,
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8, marginTop: 8 } },
                      h('button', { type: 'button', style: S.small, onClick: () => makePlan(item), disabled: busy !== '' }, '生成方案'),
                      h('button', { type: 'button', style: S.small, onClick: () => record(item, 'success'), disabled: busy !== '' || item.status === 'done' }, '记录成功'),
                      h('button', { type: 'button', style: S.small, onClick: () => record(item, 'failure'), disabled: busy !== '' || item.status === 'done' }, '记录失败'),
                      h('button', { type: 'button', style: S.small, onClick: () => releaseItem(item), disabled: busy !== '' }, '生成发布记录'),
                    ),
                  ),
                ),
          ),
        ),
      )
    }

    const S = {
      root: { height: '100%', minHeight: 360, display: 'flex', flexDirection: 'column', background: C.base, color: C.text, overflow: 'hidden', fontFamily: 'inherit' },
      header: { display: 'flex', alignItems: 'center', gap: 16, padding: '14px 22px', borderBottom: '1px solid ' + C.border, background: C.layer1, flexWrap: 'wrap' },
      body: { flex: 1, overflow: 'auto', padding: 22, display: 'grid', gap: 16, gridTemplateColumns: 'minmax(300px, 380px) minmax(360px, 1fr)', alignContent: 'start' },
      card: { border: '1px solid ' + C.border, borderRadius: 12, background: C.layer1, padding: 16, minWidth: 0 },
      cardTitle: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 10 },
      notice: { border: '1px solid ' + C.borderStrong, borderRadius: 10, padding: '9px 12px', fontSize: 12, gridColumn: '1 / -1' },
      row: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '6px 0', borderBottom: '1px dashed ' + C.border },
      item: { border: '1px solid ' + C.border, borderRadius: 10, background: C.base, padding: 12, marginBottom: 10 },
      badge: { border: '1px solid', borderRadius: 999, padding: '1px 8px', fontSize: 11, flex: '0 0 auto' },
      button: { border: '1px solid ' + C.borderStrong, background: C.base, color: C.text, borderRadius: 8, padding: '6px 12px', fontSize: 12, cursor: 'pointer' },
      primary: { background: C.brand, borderColor: C.brand, color: '#fff' },
      small: { border: '1px solid ' + C.borderStrong, background: C.layer1, color: C.text, borderRadius: 7, padding: '4px 10px', fontSize: 11.5, cursor: 'pointer' },
      meta: { fontSize: 11, color: C.dim, marginTop: 8, lineHeight: 1.7, wordBreak: 'break-all' },
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 60, label: '自进化' }, () => null))
      },
    }
  },
})
