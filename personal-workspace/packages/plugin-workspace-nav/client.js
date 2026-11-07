window.__ModuleLoader__.load({
  id: '@local/plugin-workspace-nav',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NAV_SLOT = 'workspace.nav.entry'

    const C = {
      layer1: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
      layer2: 'var(--dsw-alias-bg-layer-2, #eef0f4)',
      border: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
      text: 'var(--dsw-alias-label-primary, #111827)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
    }

    const S = {
      bar: {
        position: 'fixed',
        top: 4,
        left: 200,
        height: 32,
        zIndex: 50,
        display: 'flex',
        alignItems: 'center',
        pointerEvents: 'auto',
        WebkitAppRegion: 'no-drag',
        whiteSpace: 'nowrap',
        fontFamily: 'inherit',
      },
    }

    const CSS = [
      '.pw-ws-nav-group{display:flex;align-items:center;gap:4px;padding:4px;height:32px;box-sizing:border-box;border-radius:10px;background:' + C.layer1 + ';border:1px solid ' + C.border + '}',
      '.pw-ws-nav-item{border:none;background:transparent;color:' + C.dim + ';border-radius:8px;padding:0 12px;height:24px;font-size:12px;line-height:1;font-family:inherit;cursor:pointer;white-space:nowrap}',
      '.pw-ws-nav-item:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-ws-nav-item:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
      '.pw-ws-nav-trigger{display:flex;align-items:center;gap:4px;height:32px;padding:0 12px;border:1px solid ' + C.border + ';border-radius:10px;background:' + C.layer1 + ';color:' + C.dim + ';font-size:12px;font-family:inherit;cursor:pointer}',
      '.pw-ws-nav-trigger:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-ws-nav-trigger:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
      '.pw-ws-nav-menu{position:absolute;top:36px;left:0;z-index:60;min-width:160px;padding:4px;background:' + C.layer1 + ';border:1px solid ' + C.border + ';border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.12);display:grid;gap:4px}',
      '.pw-ws-nav-menu-item{border:none;background:transparent;color:' + C.text + ';border-radius:8px;padding:0 12px;height:32px;font-size:12px;font-family:inherit;text-align:left;cursor:pointer;white-space:nowrap}',
      '.pw-ws-nav-menu-item:hover{background:' + C.layer2 + '}',
      '.pw-ws-nav-menu-item:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:-2px}',
      '.pw-ws-nav,.pw-ws-nav *{-webkit-app-region:no-drag!important}',
    ].join('\n')

    function labelOf(options) {
      const value = options && options.label
      if (typeof value === 'function') {
        try {
          return String(value() || '')
        } catch (_error) {
          return ''
        }
      }
      return typeof value === 'string' ? value : ''
    }

    /** 只读导航入口注册；不关心入口来自哪个插件。 */
    function readEntries(slots) {
      if (!slots || typeof slots.entriesOfSlot !== 'function') return []
      const seen = new Set()
      const items = []
      for (const entry of slots.entriesOfSlot(NAV_SLOT)) {
        const options = (entry && entry.options) || {}
        const id = typeof options.id === 'string' ? options.id : ''
        const label = labelOf(options)
        if (!id || !label || seen.has(id)) continue
        seen.add(id)
        items.push({ id, label, order: Number.isFinite(options.order) ? options.order : 0 })
      }
      return items.sort((left, right) => left.order - right.order || left.label.localeCompare(right.label))
    }

    const COMPACT_QUERY = '(max-width: 840px)'

    function NavBar({ slots, getLayout }) {
      const [items, setItems] = useState(() => readEntries(slots))
      const [compact, setCompact] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(COMPACT_QUERY).matches)
      const [openMenu, setOpenMenu] = useState(false)
      const rootRef = useRef(null)
      const triggerRef = useRef(null)
      const menuRef = useRef(null)

      useEffect(() => {
        if (!slots) return undefined
        const refresh = () => {
          const next = readEntries(slots)
          setItems((current) => {
            const same = current.length === next.length && current.every((item, index) => item.id === next[index].id && item.label === next[index].label)
            return same ? current : next
          })
        }
        refresh()
        const dispose = typeof slots.subscribe === 'function' ? slots.subscribe(NAV_SLOT, refresh) : undefined
        return typeof dispose === 'function' ? dispose : undefined
      }, [slots])

      useEffect(() => {
        if (typeof window.matchMedia !== 'function') return undefined
        const query = window.matchMedia(COMPACT_QUERY)
        const sync = () => {
          setCompact(query.matches)
          if (!query.matches) setOpenMenu(false)
        }
        sync()
        if (typeof query.addEventListener === 'function') query.addEventListener('change', sync)
        else if (typeof query.addListener === 'function') query.addListener(sync)
        return () => {
          if (typeof query.removeEventListener === 'function') query.removeEventListener('change', sync)
          else if (typeof query.removeListener === 'function') query.removeListener(sync)
        }
      }, [])

      useEffect(() => {
        if (!openMenu) return undefined
        const onDown = (event) => {
          if (rootRef.current && !rootRef.current.contains(event.target)) setOpenMenu(false)
        }
        document.addEventListener('mousedown', onDown, true)
        return () => document.removeEventListener('mousedown', onDown, true)
      }, [openMenu])

      const open = (id) => {
        const layout = getLayout ? getLayout() : null
        if (!layout || typeof layout.selectPanel !== 'function') return
        try {
          layout.selectPanel(id)
        } catch (error) {
          console.error('[workspace-nav] 打不开面板：' + id, error)
        }
      }

      const choose = (id) => {
        setOpenMenu(false)
        if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
        open(id)
      }

      const onMenuKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          setOpenMenu(false)
          if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
        event.preventDefault()
        const nodes = menuRef.current ? Array.from(menuRef.current.querySelectorAll('[role="menuitem"]')) : []
        if (nodes.length === 0) return
        const current = nodes.indexOf(document.activeElement)
        let next = current
        if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % nodes.length
        if (event.key === 'ArrowUp') next = current < 0 ? nodes.length - 1 : (current - 1 + nodes.length) % nodes.length
        if (event.key === 'Home') next = 0
        if (event.key === 'End') next = nodes.length - 1
        if (nodes[next]) nodes[next].focus()
      }

      if (items.length === 0) return null

      if (compact) {
        return h(
          'div',
          { style: S.bar, className: 'pw-ws-nav', 'data-pw-nav': '1', ref: rootRef },
          h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
          h(
            'button',
            {
              ref: triggerRef,
              type: 'button',
              className: 'pw-ws-nav-trigger',
              'aria-haspopup': 'menu',
              'aria-expanded': openMenu,
              onClick: () => setOpenMenu((value) => !value),
              onKeyDown: (event) => {
                if (event.key !== 'ArrowDown') return
                event.preventDefault()
                setOpenMenu(true)
              },
            },
            '导航',
            h('span', { 'aria-hidden': true, style: { fontSize: 10, lineHeight: 1 } }, '▾'),
          ),
          openMenu
            ? h(
                'div',
                { className: 'pw-ws-nav-menu', role: 'menu', 'aria-label': '工作台面板', ref: menuRef, onKeyDown: onMenuKeyDown },
                items.map((item, index) =>
                  h('button', {
                    key: item.id,
                    type: 'button',
                    role: 'menuitem',
                    className: 'pw-ws-nav-menu-item',
                    autoFocus: index === 0,
                    onClick: () => choose(item.id),
                  }, item.label),
                ),
              )
            : null,
        )
      }

      return h(
        'div',
        { style: S.bar, className: 'pw-ws-nav', 'data-pw-nav': '1', ref: rootRef },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h(
          'div',
          { className: 'pw-ws-nav-group', role: 'navigation', 'aria-label': '工作台面板' },
          items.map((item) =>
            h('button', { key: item.id, type: 'button', className: 'pw-ws-nav-item', onClick: () => open(item.id) }, item.label),
          ),
        ),
      )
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
        const slots = ctx.slots
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'workspace-nav',
              order: 4,
              children: { [NAV_SLOT]: { kind: 'list', scope: 'root' } },
            },
            () => h(NavBar, { slots, getLayout }),
          ),
        )
      },
    }
  },
})
