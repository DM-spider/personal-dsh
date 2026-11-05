window.__ModuleLoader__.load({
  id: '@local/feishu-lab',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PANEL_KEY = 'feishu-lab'
    const ACCOUNTS_URL = '/feishu-lab/feishu/accounts'
    const SWITCH_URL = '/feishu-lab/feishu/switch'
    const STATE_URL = '/feishu-lab/feishu/state'
    const REPORT_PATH = '/feishu-lab/report'
    const CACHE_KEY = 'feishu-lab:accounts'

    // 圆圈颜色按账号顺序取，重复使用即可。
    const PALETTE = ['#3370ff', '#00b578', '#f59e0b', '#8b5cf6', '#ef4444', '#0ea5e9']

    const C = {
      base: 'var(--dsw-alias-bg-base, #ffffff)',
      layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
      layer2: 'var(--dsw-alias-bg-layer-2, #eef0f3)',
      border: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(0,0,0,0.16))',
      text: 'var(--dsw-alias-label-primary, #111827)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      ok: 'var(--dsw-alias-state-success-primary, #10b981)',
      warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
      err: 'var(--dsw-alias-state-error-primary, #ef4444)',
    }

    /* ---------------- 诊断上报（开发期用，失败不影响界面） ---------------- */
    async function report(event, data) {
      try {
        const payload = JSON.stringify({ at: new Date().toISOString(), event, data })
        const injected = window.__FEISHU_LAB_ORIGIN__
        const url = typeof injected === 'string' && injected ? injected.replace(/\/+$/, '') + REPORT_PATH : REPORT_PATH
        await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, keepalive: true })
      } catch (_error) {
        /* ignore */
      }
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

    function readCache() {
      try {
        const raw = localStorage.getItem(CACHE_KEY)
        const value = raw ? JSON.parse(raw) : null
        if (!value || !Array.isArray(value.accounts)) return { accounts: [], active: '', at: '' }
        return { accounts: value.accounts, active: value.active || '', at: value.at || '' }
      } catch (_error) {
        return { accounts: [], active: '', at: '' }
      }
    }

    function writeCache(value) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(value))
      } catch (_error) {
        /* ignore */
      }
    }

    function clock() {
      const d = new Date()
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
    }

    function shortLabel(name) {
      const value = String(name || '').trim()
      if (!value) return '?'
      return value.slice(0, 2)
    }

    /* -------------------------------- 工作台 -------------------------------- */
    function Workbench() {
      const cached = readCache()
      const [accounts, setAccounts] = useState(cached.accounts)
      const [active, setActive] = useState(cached.active)
      const [scannedAt, setScannedAt] = useState(cached.at)
      const [runtime, setRuntime] = useState(null)
      const [entries, setEntries] = useState([])
      const [busy, setBusy] = useState('')

      const log = useCallback((text, tone) => {
        setEntries((prev) => prev.concat({ at: clock(), text, tone: tone || 'info' }).slice(-60))
      }, [])

      const persist = useCallback((nextAccounts, nextActive) => {
        const at = new Date().toISOString()
        setAccounts(nextAccounts)
        setActive(nextActive)
        setScannedAt(at)
        writeCache({ accounts: nextAccounts, active: nextActive, at })
      }, [])

      const refreshState = useCallback(async () => {
        const result = await callJson(STATE_URL)
        if (result && typeof result === 'object') setRuntime(result)
      }, [])

      useEffect(() => {
        refreshState()
        const timer = window.setInterval(refreshState, 12000)
        return () => window.clearInterval(timer)
      }, [refreshState])

      const scan = useCallback(async () => {
        setBusy('scan')
        log('扫描飞书账号…（会短暂打开账号浮层）')
        const result = await callJson(ACCOUNTS_URL)
        setBusy('')
        if (!result.ok) {
          log('扫描失败：' + (result.error || '') + (result.message ? ' ' + result.message : ''), 'err')
          report('scan-failed', result)
          return
        }
        const list = (Array.isArray(result.accounts) ? result.accounts : []).map((item) => ({
          name: item.name,
          active: Boolean(item.active),
        }))
        persist(list, result.active || '')
        if (result.locked) {
          log('屏幕已锁定：点击进不了安全桌面，这次只能读到当前账号。解锁后点「刷新账号」。', 'err')
        } else {
          log('读到 ' + list.length + ' 个账号：' + list.map((a) => (a.active ? a.name + '（当前）' : a.name)).join('、'), list.length ? 'ok' : 'warn')
        }
        report('scan', { count: list.length, names: list.map((a) => a.name), active: result.active || '', locked: Boolean(result.locked) })
      }, [log, persist])

      const switchTo = useCallback(
        async (account) => {
          setBusy(account.name)
          log('切到 ' + account.name + '…')
          const result = await callJson(SWITCH_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: account.name }),
          })
          setBusy('')
          if (result.locked) {
            log('屏幕已锁定：点击进不了安全桌面，切换没有生效。解锁后再点。', 'err')
          } else if (result.ok) {
            persist(
              accounts.map((item) => ({ name: item.name, active: item.name === account.name })),
              account.name,
            )
            log('已切到 ' + account.name + '，飞书已到前台', 'ok')
          } else if (result.error === 'account-not-found') {
            log('飞书里找不到这个账号：' + account.name + '，先点「刷新账号」', 'err')
          } else {
            log('切换失败：' + (result.error || '') + (result.message ? ' ' + result.message : ''), 'err')
          }
          report('switch', { name: account.name, result })
        },
        [accounts, log, persist],
      )

      const stateText =
        runtime === null
          ? '状态读取中…'
          : !runtime.running
            ? '飞书未运行'
            : runtime.locked
              ? '屏幕已锁定，无法操作'
              : !runtime.windowFound
                ? '飞书窗口未找到'
                : '飞书运行中 · 当前 ' + (active || '未知')
      const stateColor = runtime === null ? C.dim : !runtime.running || runtime.locked || !runtime.windowFound ? C.err : C.dim

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          { style: S.header },
          h('strong', { style: { fontSize: 15, color: C.text, whiteSpace: 'nowrap' } }, '我的工作台'),
          h(FeishuGroup, { accounts, active, busy, onPick: switchTo }),
          h(
            'div',
            { style: { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' } },
            h('span', { style: { fontSize: 11, color: stateColor } }, stateText),
            h(
              'button',
              { type: 'button', style: S.button, onClick: scan, disabled: busy === 'scan' },
              busy === 'scan' ? '扫描中…' : accounts.length ? '刷新账号' : '扫描账号',
            ),
          ),
        ),
        h(
          'div',
          { style: S.body },
          h(
            'div',
            { style: S.card },
            h('div', { style: S.cardTitle }, '账号'),
            accounts.length === 0
              ? h(
                  'div',
                  { style: { fontSize: 12, color: C.dim, lineHeight: 1.8 } },
                  '还没读到账号。点右上角「扫描账号」读取飞书里已登录的账号——扫描会短暂打开飞书的账号浮层，读完自动关掉。',
                )
              : accounts.map((account, index) =>
                  h(
                    'div',
                    { key: account.name, style: S.acctRow },
                    h(
                      'span',
                      {
                        style: {
                          ...S.avatar,
                          background: account.active ? PALETTE[index % PALETTE.length] : 'transparent',
                          borderColor: PALETTE[index % PALETTE.length],
                          color: account.active ? '#fff' : PALETTE[index % PALETTE.length],
                        },
                      },
                      shortLabel(account.name),
                    ),
                    h(
                      'span',
                      { style: { flex: 1, minWidth: 0, fontSize: 12, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      account.name,
                    ),
                    account.active
                      ? h('span', { style: { ...S.badge, color: C.ok, borderColor: C.ok } }, '当前')
                      : h(
                          'button',
                          {
                            type: 'button',
                            style: S.button,
                            disabled: busy === account.name,
                            onClick: () => switchTo(account),
                          },
                          busy === account.name ? '切换中…' : '切换',
                        ),
                  ),
                ),
            h(
              'div',
              { style: { marginTop: 12, fontSize: 11, color: C.dim, lineHeight: 1.8 } },
              '未读说明：飞书原生客户端只给当前账号渲染未读角标，其它账号读不到。这里不编造数字——只有当前账号显示红点，其余账号如实留空。',
            ),
            scannedAt
              ? h(
                  'div',
                  { style: { marginTop: 8, fontSize: 11, color: C.dim } },
                  '上次扫描：' + new Date(scannedAt).toLocaleTimeString('zh-CN', { hour12: false }),
                )
              : null,
          ),
          h(
            'div',
            { style: S.card },
            h('div', { style: S.cardTitle }, '运行日志'),
            h(
              'div',
              { style: S.logBox },
              entries.length === 0
                ? h('div', { style: { color: C.dim, fontSize: 12 } }, '暂无记录')
                : entries.map((entry, index) =>
                    h(
                      'div',
                      { key: index, style: S.logRow },
                      h('span', { style: { color: C.dim, fontVariantNumeric: 'tabular-nums' } }, entry.at),
                      h(
                        'span',
                        {
                          style: {
                            color: entry.tone === 'err' ? C.err : entry.tone === 'ok' ? C.ok : entry.tone === 'warn' ? C.warn : C.text,
                            wordBreak: 'break-word',
                          },
                        },
                        entry.text,
                      ),
                    ),
                  ),
            ),
          ),
        ),
      )
    }

    function FeishuGroup(props) {
      const { accounts, active, busy, onPick } = props
      return h(
        'div',
        { style: S.group },
        h('span', { style: S.groupLabel }, '飞书 · 内部账号'),
        h(
          'div',
          { style: { display: 'flex', gap: 10, paddingLeft: 76 } },
          accounts.length === 0
            ? h('span', { style: { fontSize: 11, color: C.dim, lineHeight: '38px' } }, '点右侧「扫描账号」读取')
            : accounts.map((account, index) => {
                const color = PALETTE[index % PALETTE.length]
                const isActive = account.name === active || account.active
                const hint = isActive ? '当前账号' : '点击切换'
                return h(
                  'span',
                  { key: account.name, style: { display: 'inline-flex' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      title: account.name + '（' + hint + '）',
                      'aria-label': '飞书账号 ' + account.name + '，' + hint,
                      disabled: busy === account.name,
                      onClick: () => onPick(account),
                      style: {
                        ...S.circle,
                        borderColor: color,
                        color: isActive ? '#fff' : color,
                        background: isActive ? color : 'transparent',
                        opacity: busy === account.name ? 0.55 : 1,
                      },
                    },
                    busy === account.name ? '…' : shortLabel(account.name),
                  ),
                )
              }),
        ),
      )
    }

    /* --------------------------- 窗口标题栏 --------------------------- *
     * 挂在 shell.overlay（整框浮层、默认点击穿透），定位到 Windows 标题栏
     * 右侧、窗口按钮左边。指针事件只在自己这一条上打开，不挡下面的应用。
     * ------------------------------------------------------------------ */
    const ENTRY = [
      { key: 'archive', label: '归档', panel: true },
      { key: 'daily-report', label: '报告', panel: true },
      { key: 'session-sync', label: '会话', panel: true },
      { key: 'evolution', label: '自进化', status: '/evolution/status', action: '/evolution/scan', actionLabel: '读取文件' },
    ]

    function TopBar(props) {
      const layout = props.layout
      const getLayout = props.getLayout
      const [cache, setCache] = useState(readCache())
      const [runtime, setRuntime] = useState(null)
      const [busy, setBusy] = useState('')
      const [openKey, setOpenKey] = useState(null)
      const [data, setData] = useState({})
      const [notice, setNotice] = useState('')
      const [left, setLeft] = useState(200)
      const barRef = useRef(null)

      // 顶栏左侧是宿主的菜单（应用/编辑），侧边栏收起时它会左移；
      // 这里实时量一下菜单右边缘，换算到浮层自己的坐标系，避免压住它。
      useEffect(() => {
        const collect = (root, out) => {
          for (const node of root.querySelectorAll('*')) {
            out.push(node)
            if (node.shadowRoot) collect(node.shadowRoot, out)
          }
        }
        const measure = () => {
          const bar = barRef.current
          if (!bar) return
          const nodes = []
          collect(document.body, nodes)
          let right = 0
          for (const node of nodes) {
            const text = (node.textContent || '').replace(/\s+/g, '')
            if (text !== '应用' && text !== '编辑') continue
            const rect = node.getBoundingClientRect()
            if (!rect.width || rect.height > 80 || rect.top < -2 || rect.top > 90) continue
            right = Math.max(right, rect.right)
          }
          if (!right) return
          const rect = bar.getBoundingClientRect()
          const styleLeft = parseFloat(window.getComputedStyle(bar).left) || 0
          const offset = rect.left - styleLeft
          setLeft(Math.max(200, Math.round(right - offset + 12)))
        }
        const timer = window.setTimeout(measure, 80)
        const onPointer = () => window.setTimeout(measure, 200)
        window.addEventListener('resize', measure)
        document.addEventListener('click', onPointer, true)
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        if (observer) observer.observe(document.body)
        return () => {
          window.clearTimeout(timer)
          window.removeEventListener('resize', measure)
          document.removeEventListener('click', onPointer, true)
          if (observer) observer.disconnect()
        }
      }, [])

      useEffect(() => {
        const pull = () => setCache(readCache())
        pull()
        const timer = window.setInterval(pull, 5000)
        return () => window.clearInterval(timer)
      }, [])

      useEffect(() => {
        let alive = true
        const tick = async () => {
          const result = await callJson(STATE_URL)
          if (alive && result && typeof result === 'object') setRuntime(result)
        }
        tick()
        const timer = window.setInterval(tick, 10000)
        // 从飞书切回 DSH 时立刻对一次，不必等下一个轮询周期。
        const onFocus = () => {
          tick()
        }
        window.addEventListener('focus', onFocus)
        return () => {
          alive = false
          window.clearInterval(timer)
          window.removeEventListener('focus', onFocus)
        }
      }, [])

      useEffect(() => {
        if (!openKey) return undefined
        const onDown = (event) => {
          const target = event.target
          if (target && target.closest && target.closest('[data-pw-topbar]')) return
          setOpenKey(null)
        }
        window.addEventListener('mousedown', onDown, true)
        return () => window.removeEventListener('mousedown', onDown, true)
      }, [openKey])

      const load = useCallback(async (entry) => {
        const result = await callJson(entry.status)
        setData((prev) => ({ ...prev, [entry.key]: result }))
      }, [])

      const toggle = useCallback(
        async (entry) => {
          if (openKey === entry.key) {
            setOpenKey(null)
            return
          }
          setOpenKey(entry.key)
          await load(entry)
        },
        [openKey, load],
      )

      const act = useCallback(
        async (entry) => {
          setBusy(entry.key)
          const result = await callJson(entry.action, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
          setBusy('')
          setData((prev) => ({ ...prev, [entry.key + ':action']: result }))
          await load(entry)
        },
        [load],
      )

      const switchTo = useCallback(
        async (account) => {
          setBusy(account.name)
          const result = await callJson(SWITCH_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: account.name }),
          })
          setBusy('')
          if (!result.ok && !result.locked) {
            // 失败必须可见，否则用户只看到"点了没反应"。
            setNotice('切换失败：' + (result.error || '未知错误'))
            window.setTimeout(() => setNotice(''), 4000)
            return
          }
          const next = (cache.accounts || []).map((item) => ({ ...item, active: item.name === account.name }))
          const value = { accounts: next, active: account.name, at: new Date().toISOString() }
          writeCache(value)
          setCache(value)
        },
        [cache],
      )

      const selectMain = useCallback(
        (key) => {
          const target = layout || (typeof getLayout === 'function' ? getLayout() : null)
          if (!target || typeof target.selectPanel !== 'function') {
            setNotice('找不到导航服务，面板打不开')
            window.setTimeout(() => setNotice(''), 5000)
            return
          }
          try {
            target.selectPanel(key)
          } catch (error) {
            setNotice('面板打不开：' + String((error && error.message) || error))
            window.setTimeout(() => setNotice(''), 5000)
          }
        },
        [getLayout, layout],
      )

      const accounts = cache.accounts || []
      // 以飞书实时状态为准：用户在飞书里自己切换，高亮也要跟着走。
      const liveActive = runtime && typeof runtime.active === 'string' && runtime.active ? runtime.active : ''
      const activeName = liveActive || cache.active || ''
      const locked = runtime ? Boolean(runtime.locked) : false
      const running = runtime ? runtime.running !== false : true
      // 托盘只是窗口不在前台，点一下会自动唤回，不算异常，不给红点。
      const warn = runtime ? !running || locked : false

      // 飞书里切换了账号就回写缓存，保证面板和下次打开时显示一致。
      useEffect(() => {
        if (!liveActive || cache.active === liveActive) return
        const next = (cache.accounts || []).map((item) => ({ ...item, active: item.name === liveActive }))
        const value = { ...cache, accounts: next, active: liveActive, at: new Date().toISOString() }
        writeCache(value)
        setCache(value)
      }, [liveActive, cache])
      const signalHint = !runtime
        ? '正在读取飞书状态…'
        : !running
          ? '飞书未运行'
          : !runtime.windowFound
            ? '飞书在托盘，点圆圈会先唤回窗口再切换'
            : '双击打开工作台'

      return h(
        'div',
        { style: { ...T.bar, left }, className: 'pw-topbar', 'data-pw-topbar': '1', ref: barRef },
        h('style', {
          dangerouslySetInnerHTML: {
            // 标题栏是窗口拖动区；这条规则让整条顶栏退出拖动，否则点击会被当成拖窗口吞掉。
            __html: '.pw-topbar,.pw-topbar *{-webkit-app-region:no-drag!important}',
          },
        }),
        h(
          'div',
          { style: T.frame, title: '飞书内部账号 · ' + signalHint, onDoubleClick: () => selectMain(PANEL_KEY) },
          accounts.length === 0
            ? h(BarButton, { label: '扫描账号', title: '还没有账号数据，点这里扫描', onClick: () => selectMain(PANEL_KEY) })
            : accounts.map((account, index) =>
                h(AccountDot, {
                  key: account.name,
                  account,
                  color: PALETTE[index % PALETTE.length],
                  active: liveActive ? account.name === liveActive : account.name === activeName || account.active,
                  busy: busy === account.name,
                  onClick: () => switchTo(account),
                }),
              ),
          warn
            ? h('span', { style: T.warn, title: signalHint })
            : null,
          notice
            ? h('span', { style: { ...T.warn, background: C.warn, marginLeft: 2 }, title: notice })
            : null,
        ),
        ENTRY.map((entry) =>
          h(
            'div',
            { key: entry.key, style: { position: 'relative' } },
            h(BarButton, {
              label: entry.label,
              active: openKey === entry.key,
              onClick: () => (entry.panel ? selectMain(entry.key) : toggle(entry)),
            }),
            openKey === entry.key && !entry.panel
              ? h(Popover, {
                  entry,
                  data: data[entry.key],
                  result: data[entry.key + ':action'],
                  busy: busy === entry.key,
                  onAction: () => act(entry),
                  onOpenPanel: () => {
                    setOpenKey(null)
                    selectMain(entry.key)
                  },
                })
              : null,
          ),
        ),
      )
    }

    function BarButton(props) {
      const [hover, setHover] = useState(false)
      const active = Boolean(props.active)
      return h(
        'button',
        {
          type: 'button',
          title: props.title || undefined,
          onClick: props.onClick,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            ...T.btn,
            background: active || hover ? C.layer2 : 'transparent',
            color: active ? C.text : C.dim,
          },
        },
        props.label,
      )
    }

    function AccountDot(props) {
      const [hover, setHover] = useState(false)
      const { account, color, active, busy } = props
      const title = account.name + (active ? '（当前）' : '')
      return h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': '飞书账号 ' + account.name + (active ? '，当前' : ''),
          disabled: busy,
          onClick: props.onClick,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            ...T.dot,
            borderColor: color,
            background: active ? color : hover ? color + '22' : 'transparent',
            color: active ? '#fff' : color,
            opacity: busy ? 0.5 : 1,
            transform: hover ? 'translateY(-1px)' : 'none',
          },
        },
        busy ? '·' : shortLabel(account.name),
      )
    }

    function Popover(props) {
      const { entry, data, result, busy, onAction, onOpenPanel } = props
      const lines = []
      if (!data) lines.push('读取中…')
      else if (!data.ok) lines.push('读取失败：' + (data.error || ''))
      else {
        const counts = data.counts || {}
        lines.push('待处理 ' + (counts.todo || 0) + ' · 需人工 ' + (counts.blocked || 0) + ' · 完成 ' + (counts.done || 0))
      }
      if (result) lines.push(result.ok ? '已执行' : '执行失败：' + (result.error || ''))

      return h(
        'div',
        { style: T.pop },
        lines.map((line, index) => h('div', { key: index, style: T.popLine }, line)),
        h(
          'div',
          { style: T.popActions },
          h('button', { type: 'button', style: T.small, disabled: busy, onClick: onAction }, busy ? '执行中…' : entry.actionLabel),
          h('button', { type: 'button', style: T.small, onClick: onOpenPanel }, '打开面板'),
        ),
      )
    }

    const S = {
      root: {
        height: '100%',
        minHeight: 380,
        display: 'flex',
        flexDirection: 'column',
        background: C.base,
        color: C.text,
        overflow: 'hidden',
        fontFamily: 'inherit',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: 18,
        padding: '14px 22px',
        borderBottom: '1px solid ' + C.border,
        background: C.layer1,
        flexWrap: 'wrap',
      },
      body: {
        flex: 1,
        overflow: 'auto',
        padding: 22,
        display: 'grid',
        gap: 16,
        gridTemplateColumns: 'minmax(320px, 1fr) minmax(320px, 1fr)',
        alignContent: 'start',
      },
      card: { border: '1px solid ' + C.border, borderRadius: 12, background: C.layer1, padding: 16, minWidth: 0 },
      cardTitle: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 10 },
      group: {
        position: 'relative',
        border: '1px solid ' + C.borderStrong,
        borderRadius: 999,
        padding: '7px 12px 7px 14px',
        background: C.base,
      },
      groupLabel: {
        position: 'absolute',
        left: 14,
        top: -9,
        padding: '0 6px',
        background: C.layer1,
        color: C.dim,
        fontSize: 10,
        letterSpacing: 0.4,
        whiteSpace: 'nowrap',
      },
      circle: {
        width: 38,
        height: 38,
        borderRadius: '50%',
        border: '1.6px solid',
        background: 'transparent',
        fontSize: 11,
        fontWeight: 600,
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        transition: 'box-shadow 120ms ease, background 120ms ease',
        padding: 0,
        letterSpacing: -0.2,
      },
      avatar: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 34,
        height: 34,
        borderRadius: '50%',
        border: '1.4px solid',
        fontSize: 11,
        fontWeight: 600,
        flex: '0 0 auto',
      },
      badge: {
        border: '1px solid',
        borderRadius: 999,
        padding: '1px 7px',
        fontSize: 10,
        flex: '0 0 auto',
      },
      button: {
        border: '1px solid ' + C.borderStrong,
        background: C.base,
        color: C.text,
        borderRadius: 8,
        padding: '5px 11px',
        fontSize: 12,
        cursor: 'pointer',
        flex: '0 0 auto',
      },
      acctRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 0',
        borderBottom: '1px dashed ' + C.border,
      },
      logBox: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        maxHeight: 360,
        overflow: 'auto',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        lineHeight: 1.7,
      },
      logRow: { display: 'flex', gap: 10 },
    }

    const T = {
      bar: {
        position: 'fixed',
        top: 5,
        left: 150,
        height: 30,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        pointerEvents: 'auto',
        WebkitAppRegion: 'no-drag',
        zIndex: 50,
        whiteSpace: 'nowrap',
      },
      frame: {
        display: 'flex',
        alignItems: 'center',
        gap: 9,
        height: 30,
        padding: '0 12px',
        boxSizing: 'border-box',
        borderRadius: 9,
        background: C.layer1,
        border: '1px solid ' + C.border,
      },
      dot: {
        width: 28,
        height: 20,
        borderRadius: 999,
        border: '1.3px solid',
        background: 'transparent',
        fontSize: 9.5,
        fontWeight: 600,
        cursor: 'pointer',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        fontFamily: 'inherit',
        lineHeight: '20px',
        padding: 0,
        flex: '0 0 auto',
        transition: 'transform 100ms ease, background 100ms ease',
      },
      warn: { width: 6, height: 6, borderRadius: '50%', background: C.err, marginLeft: 3, flex: '0 0 auto' },
      btn: {
        border: 'none',
        background: 'transparent',
        color: C.dim,
        borderRadius: 6,
        padding: '3px 7px',
        fontSize: 11,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        lineHeight: 1.4,
        transition: 'background 100ms ease, color 100ms ease',
      },
      small: {
        border: '1px solid ' + C.borderStrong,
        background: C.base,
        color: C.text,
        borderRadius: 6,
        padding: '3px 9px',
        fontSize: 11,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      pop: {
        position: 'absolute',
        top: 34,
        left: 0,
        zIndex: 60,
        minWidth: 224,
        background: C.layer1,
        border: '1px solid ' + C.borderStrong,
        borderRadius: 10,
        boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
        padding: 10,
      },
      popLine: { fontSize: 11.5, color: C.text, marginBottom: 4, whiteSpace: 'nowrap' },
      popActions: { display: 'flex', gap: 6, marginTop: 6 },
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // dsh 更新后 ctx.get('layout') 不一定还拿得到服务，两个入口都试一遍。
        const getLayout = () => {
          try {
            if (ctx.layout && typeof ctx.layout.selectPanel === 'function') return ctx.layout
          } catch (_error) {
            /* 没声明 inject 时可能抛错，继续走下一条 */
          }
          try {
            const value = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
            if (value && typeof value.selectPanel === 'function') return value
          } catch (_error) {
            /* 拿不到就当不可用 */
          }
          return null
        }
        const layout = getLayout()
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'personal-workspace-topbar', order: 5 }, () => h(TopBar, { layout, getLayout })),
        )
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, () => h(Workbench)))
      },
    }
  },
})
