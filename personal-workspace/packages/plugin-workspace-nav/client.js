window.__ModuleLoader__.load({
  id: '@local/plugin-workspace-nav',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useLayoutEffect, useRef, useState } = React

    const NAV_SLOT = 'workspace.nav.entry'
    const ENTRY_GLYPHS = {
      archive: 'archive',
      'session-sync': 'session',
      'daily-report': 'report',
      evolution: 'evolution',
    }
    const RAIL_FLYOUT_WIDTH = 176
    const FLYOUT_GAP = 8
    const VIEWPORT_MARGIN = 8
    const ITEM_HEIGHT = 32
    const ITEM_GAP = 2
    const FLYOUT_CHROME = 10
    const C = {
      layer2: 'var(--dsw-alias-bg-layer-2, #eef0f4)',
      text: 'var(--dsw-alias-label-primary, #111827)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
    }

    const CSS = [
      '.pw-pdsh{display:flex;width:100%;min-width:0;font-family:inherit}',
      '.pw-pdsh.is-rail{width:auto;justify-content:center}',
      '.pw-pdsh-head{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 8px;border:none;background:transparent;color:' + C.dim + ';border-radius:8px;font-size:13px;line-height:1;font-family:inherit;cursor:pointer;text-align:left}',
      '.pw-pdsh-head:hover,.pw-pdsh-head[aria-expanded="true"]{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-pdsh-head:focus-visible,.pw-pdsh-item:focus-visible,.pw-pdsh-rail:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:-2px}',
      '.pw-pdsh-icon{flex:none;display:flex;align-items:center;justify-content:center;width:16px;height:16px;color:inherit}',
      '.pw-pdsh-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pw-pdsh-caret{flex:none;font-size:10px;line-height:1;opacity:.7;transform-origin:50% 50%;transition:transform .12s}',
      '.pw-pdsh-head[aria-expanded="true"] .pw-pdsh-caret{transform:rotate(180deg)}',
      '.pw-pdsh-item{display:flex;align-items:center;gap:8px;width:100%;height:' + ITEM_HEIGHT + 'px;padding:0 10px;border:none;background:transparent;color:' + C.text + ';border-radius:8px;font-size:13px;line-height:1;font-family:inherit;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pw-pdsh-item:hover{background:' + C.layer2 + '}',
      '.pw-pdsh-item[aria-current="page"]{background:' + C.layer2 + ';color:' + C.text + ';font-weight:500;box-shadow:inset 2px 0 0 ' + C.brand + '}',
      '.pw-pdsh-rail{display:flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:none;background:transparent;color:' + C.dim + ';border-radius:8px;font-family:inherit;cursor:pointer}',
      '.pw-pdsh-rail:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-pdsh-flyout{position:fixed;z-index:1000;display:flex;flex-direction:column;gap:' + ITEM_GAP + 'px;max-height:calc(100dvh - 16px);overflow:auto;box-sizing:border-box;padding:4px;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.12),0 1px 3px rgba(0,0,0,.06)}',
      '.pw-pdsh-glyph{flex:none;display:flex;align-items:center;justify-content:center;width:16px;height:16px;color:' + C.dim + '}',
      '.pw-pdsh-item:hover .pw-pdsh-glyph,.pw-pdsh-item[aria-current="page"] .pw-pdsh-glyph{color:' + C.text + '}',
      '@media(prefers-reduced-motion:reduce){.pw-pdsh-caret{transition:none}}',
    ].join('\n')

    function labelOf(options) {
      const value = options && options.label
      if (typeof value === 'function') {
        try { return String(value() || '') } catch (_error) { return '' }
      }
      return typeof value === 'string' ? value : ''
    }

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

    function readActivePanelId(layout) {
      try {
        const snapshot = layout?.panelInfo?.getSnapshot?.()
        return typeof snapshot?.activePanelId === 'string' ? snapshot.activePanelId : null
      } catch (_error) {
        return null
      }
    }

    function estimateHeight(count) {
      return count * ITEM_HEIGHT + Math.max(0, count - 1) * ITEM_GAP + FLYOUT_CHROME
    }

    function placeFlyout(rect, height, rail) {
      const safeHeight = Math.min(height, window.innerHeight - VIEWPORT_MARGIN * 2)
      if (rail) {
        const width = Math.min(RAIL_FLYOUT_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
        const right = rect.right + FLYOUT_GAP
        const left = rect.left - width - FLYOUT_GAP
        const x = right + width <= window.innerWidth - VIEWPORT_MARGIN
          ? right
          : Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - width - VIEWPORT_MARGIN))
        const y = Math.max(VIEWPORT_MARGIN, Math.min(rect.bottom - safeHeight, window.innerHeight - safeHeight - VIEWPORT_MARGIN))
        return { left: Math.round(x), top: Math.round(y), width }
      }

      const width = Math.min(Math.max(rect.width, 160), window.innerWidth - VIEWPORT_MARGIN * 2)
      const x = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, window.innerWidth - width - VIEWPORT_MARGIN))
      const above = rect.top - safeHeight - FLYOUT_GAP
      const below = rect.bottom + FLYOUT_GAP
      const y = above >= VIEWPORT_MARGIN
        ? above
        : Math.min(below, window.innerHeight - safeHeight - VIEWPORT_MARGIN)
      return { left: Math.round(x), top: Math.round(y), width }
    }

    function PdshIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, focusable: 'false', style: { display: 'block' } },
        h('rect', { x: 1.5, y: 1.5, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 9, y: 1.5, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 1.5, y: 9, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 9, y: 9, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }))
    }

    function NavGlyph({ name }) {
      const props = {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      }
      if (name === 'archive') {
        return h('svg', props,
          h('path', { d: 'M2.5 4.5h11M3.5 4.5v8h9v-8M2.5 2.5h11v2h-11z' }),
          h('path', { d: 'M6.5 7.5h3' }))
      }
      if (name === 'report') {
        return h('svg', props,
          h('rect', { x: 3.5, y: 2.5, width: 9, height: 11, rx: 1 }),
          h('path', { d: 'M6 5.5h4M6 8h4M6 10.5h2.5' }))
      }
      if (name === 'session') {
        return h('svg', props,
          h('path', { d: 'M2.5 3.5h8v5H6l-2.5 2v-2h-1z' }),
          h('path', { d: 'M6 6h2M6 8h3.5' }))
      }
      if (name === 'evolution') {
        return h('svg', props,
          h('path', { d: 'M7.5 2.5l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z' }),
          h('path', { d: 'M12 10l.5 1.5L14 12l-1.5.5L12 14l-.5-1.5L10 12l1.5-.5z' }))
      }
      return h('svg', props,
        h('rect', { x: 3, y: 3, width: 4, height: 4, rx: 1 }),
        h('rect', { x: 9, y: 3, width: 4, height: 4, rx: 1 }),
        h('rect', { x: 3, y: 9, width: 4, height: 4, rx: 1 }),
        h('rect', { x: 9, y: 9, width: 4, height: 4, rx: 1 }))
    }

    function PdshGroup({ slots, getLayout, wide }) {
      const [items, setItems] = useState(() => readEntries(slots))
      const [open, setOpen] = useState(false)
      const [position, setPosition] = useState(null)
      const [activeId, setActiveId] = useState(null)
      const group = useRef(null)
      const trigger = useRef(null)
      const flyout = useRef(null)
      const listId = useId()

      useEffect(() => {
        if (!open) return undefined
        const dismiss = event => {
          if (group.current?.contains(event.target)) return
          setOpen(false)
          setPosition(null)
        }
        document.addEventListener('pointerdown', dismiss)
        return () => {
          document.removeEventListener('pointerdown', dismiss)
        }
      }, [open])

      useLayoutEffect(() => {
        if (!open) return undefined
        const update = () => {
          const rect = trigger.current?.getBoundingClientRect()
          if (!rect) return
          const height = flyout.current?.offsetHeight || estimateHeight(items.length)
          setPosition(placeFlyout(rect, height, wide === false))
        }
        update()
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return () => {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }, [open, items.length, wide])

      useEffect(() => {
        if (!slots) return undefined
        const refresh = () => {
          const next = readEntries(slots)
          setItems(current => {
            const same = current.length === next.length && current.every((item, index) => item.id === next[index].id && item.label === next[index].label)
            return same ? current : next
          })
        }
        refresh()
        const dispose = typeof slots.subscribe === 'function' ? slots.subscribe(NAV_SLOT, refresh) : undefined
        return typeof dispose === 'function' ? dispose : undefined
      }, [slots])

      const openPanel = id => {
        const layout = getLayout ? getLayout() : null
        if (!layout || typeof layout.selectPanel !== 'function') return
        try { layout.selectPanel(id) } catch (error) { console.error('[workspace-nav] 打不开面板：' + id, error) }
      }

      const choose = id => {
        setOpen(false)
        setPosition(null)
        trigger.current?.focus()
        openPanel(id)
      }

      const toggle = () => {
        if (items.length === 1) {
          openPanel(items[0].id)
          return
        }
        if (open) {
          setOpen(false)
          setPosition(null)
          return
        }
        const rect = trigger.current?.getBoundingClientRect()
        if (!rect) return
        setActiveId(readActivePanelId(getLayout ? getLayout() : null))
        setPosition(placeFlyout(rect, estimateHeight(items.length), wide === false))
        setOpen(true)
      }

      const onKeyDown = event => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        setOpen(false)
        setPosition(null)
        trigger.current?.focus()
      }

      const entries = () => items.map(item => h('button', {
        key: item.id,
        type: 'button',
        className: 'pw-pdsh-item',
        'aria-current': activeId === item.id ? 'page' : undefined,
        onClick: () => choose(item.id),
      },
      h('span', { className: 'pw-pdsh-glyph', 'aria-hidden': true }, h(NavGlyph, { name: ENTRY_GLYPHS[item.id] })),
      h('span', { className: 'pw-pdsh-title' }, item.label)))

      if (items.length === 0) return null

      const rail = wide === false
      const menu = open && items.length > 1 && position ? h('div', {
        ref: flyout,
        id: listId,
        className: 'pw-pdsh-flyout',
        role: 'group',
        'aria-label': 'PDSH',
        style: position,
      }, entries()) : null

      return h('div', {
        ref: group,
        className: rail ? 'pw-pdsh is-rail' : 'pw-pdsh',
        onKeyDown,
        onBlur: event => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setOpen(false)
            setPosition(null)
          }
        },
      },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        rail
          ? h('button', {
              ref: trigger,
              type: 'button',
              className: 'pw-pdsh-rail',
              'aria-label': 'PDSH',
              title: 'PDSH',
              'aria-expanded': items.length > 1 ? open : undefined,
              'aria-controls': items.length > 1 ? listId : undefined,
              onClick: toggle,
            }, h(PdshIcon))
          : h('button', {
              ref: trigger,
              type: 'button',
              className: 'pw-pdsh-head',
              'aria-expanded': items.length > 1 ? open : undefined,
              'aria-controls': items.length > 1 ? listId : undefined,
              onClick: toggle,
            },
            h('span', { className: 'pw-pdsh-icon' }, h(PdshIcon)),
            h('span', { className: 'pw-pdsh-title' }, 'PDSH'),
            h('span', { className: 'pw-pdsh-caret', 'aria-hidden': true }, '▾')),
        menu)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const getLayout = () => {
          try {
            if (ctx.layout && typeof ctx.layout.selectPanel === 'function') return ctx.layout
          } catch (_error) { /* 宿主未声明 layout 时继续查找 */ }
          try {
            const value = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
            if (value && typeof value.selectPanel === 'function') return value
          } catch (_error) { /* 拿不到就按不可用处理 */ }
          return null
        }
        const slots = ctx.slots
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'workspace-nav',
            order: 4,
            children: { [NAV_SLOT]: { kind: 'list', scope: 'root' } },
          }, props => h(PdshGroup, { slots, getLayout, wide: props && props.wide })))
      },
    }
  },
})
