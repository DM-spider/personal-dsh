window.__ModuleLoader__.load({
  id: '@local/plugin-workspace-nav',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NAV_SLOT = 'workspace.nav.entry'

    /**
     * PDSH 分组（侧栏脚部，设置上方）
     *
     * 为什么不在「插件」那一组：sidebar.panellist 的行是宿主渲染的按钮，
     * 插件只提供 {id, label, order} 和图标，点击由宿主直接打开对应面板，
     * 挂不了展开菜单。
     * 能自定义内容、并就地展开的位置是 sidebar.footer.action（脚部），
     * 所以分组放在这里：点 PDSH 就地展开四个子项，不跳页面。
     */

    const C = {
      layer2: 'var(--dsw-alias-bg-layer-2, #eef0f4)',
      text: 'var(--dsw-alias-label-primary, #111827)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
    }

    const CSS = [
      '.pw-pdsh{display:flex;flex-direction:column;gap:2px;width:100%;min-width:0;font-family:inherit}',
      '.pw-pdsh-head{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 8px;border:none;background:transparent;color:' + C.dim + ';border-radius:8px;font-size:13px;line-height:1;font-family:inherit;cursor:pointer;text-align:left}',
      '.pw-pdsh-head:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-pdsh-head[aria-expanded="true"]{color:' + C.text + '}',
      '.pw-pdsh-head:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:-2px}',
      '.pw-pdsh-icon{flex:none;display:flex;align-items:center;justify-content:center;width:16px;height:16px;color:inherit}',
      '.pw-pdsh-title{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pw-pdsh-caret{flex:none;font-size:10px;line-height:1;opacity:.7}',
      '.pw-pdsh-list{display:flex;flex-direction:column;gap:2px;padding:2px 0 2px 0}',
      '.pw-pdsh-item{display:flex;align-items:center;width:100%;height:30px;padding:0 8px 0 32px;border:none;background:transparent;color:' + C.dim + ';border-radius:8px;font-size:13px;line-height:1;font-family:inherit;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pw-pdsh-item:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-pdsh-item:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:-2px}',
      '.pw-pdsh-rail{display:flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:none;background:transparent;color:' + C.dim + ';border-radius:8px;font-family:inherit;cursor:pointer}',
      '.pw-pdsh-rail:hover{background:' + C.layer2 + ';color:' + C.text + '}',
      '.pw-pdsh-rail:focus-visible{outline:2px solid ' + C.brand + ';outline-offset:2px}',
      '.pw-pdsh-flyout{position:fixed;z-index:1000;width:150px;max-width:calc(100vw - 16px);max-height:calc(100dvh - 16px);overflow:auto;box-sizing:border-box;padding:4px;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12)}',
      '.pw-pdsh-flyout .pw-pdsh-item{padding:0 8px}',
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

    /** 只读子项注册；不关心入口来自哪个插件。 */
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

    function PdshIcon() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 1.5, y: 1.5, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
      h('rect', { x: 9, y: 1.5, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
      h('rect', { x: 1.5, y: 9, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }),
      h('rect', { x: 9, y: 9, width: 5.5, height: 5.5, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.3 }))
    }

    function PdshGroup({ slots, getLayout, wide }) {
      const [items, setItems] = useState(() => readEntries(slots))
      const [open, setOpen] = useState(false)
      const group = useRef(null)
      const trigger = useRef(null)

      useEffect(() => {
        if (!open || wide !== false) return
        const dismiss = event => { if (!group.current?.contains(event.target)) setOpen(false) }
        const close = () => setOpen(false)
        document.addEventListener('pointerdown', dismiss)
        window.addEventListener('resize', close)
        return () => {
          document.removeEventListener('pointerdown', dismiss)
          window.removeEventListener('resize', close)
        }
      }, [open, wide])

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

      const openPanel = (id) => {
        const layout = getLayout ? getLayout() : null
        if (!layout || typeof layout.selectPanel !== 'function') return
        try {
          layout.selectPanel(id)
        } catch (error) {
          console.error('[workspace-nav] 打不开面板：' + id, error)
        }
      }

      const choose = (id) => {
        setOpen(false)
        trigger.current?.focus()
        openPanel(id)
      }
      const onKeyDown = event => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }
      const entries = () => items.map(item => h('button', {
        key: item.id,
        type: 'button',
        className: 'pw-pdsh-item',
        onClick: () => choose(item.id),
      }, item.label))

      if (items.length === 0) return null

      if (wide === false) {
        const rect = open ? trigger.current?.getBoundingClientRect() : null
        return h('div', { ref: group, onKeyDown,
          onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) },
        }, h('button', {
          ref: trigger,
          type: 'button',
          className: 'pw-pdsh-rail',
          'aria-label': 'PDSH',
          title: 'PDSH',
          'aria-expanded': items.length > 1 ? open : undefined,
          onClick: () => {
            if (items.length === 1) openPanel(items[0].id)
            else setOpen((value) => !value)
          },
        },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h(PdshIcon)),
        rect && items.length > 1 ? h('div', {
          className: 'pw-pdsh-list pw-pdsh-flyout',
          role: 'group',
          'aria-label': 'PDSH',
          style: {
            left: Math.max(8, Math.min(rect.right + 8, window.innerWidth - 158)),
            top: Math.max(8, Math.min(rect.top, window.innerHeight - (items.length * 32 + 16))),
          },
        }, entries()) : null)
      }

      return h('div', { className: 'pw-pdsh', onKeyDown },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('button', {
          ref: trigger,
          type: 'button',
          className: 'pw-pdsh-head',
          'aria-expanded': open,
          onClick: () => setOpen((value) => !value),
        },
        h('span', { className: 'pw-pdsh-icon' }, h(PdshIcon)),
        h('span', { className: 'pw-pdsh-title' }, 'PDSH'),
        h('span', { className: 'pw-pdsh-caret', 'aria-hidden': true }, open ? '▾' : '▸')),
        open
          ? h('div', { className: 'pw-pdsh-list', role: 'group', 'aria-label': 'PDSH' }, entries())
          : null)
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

        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'workspace-nav',
              order: 4,
              children: { [NAV_SLOT]: { kind: 'list', scope: 'root' } },
            },
            (props) => h(PdshGroup, { slots, getLayout, wide: props && props.wide }),
          ),
        )
      },
    }
  },
})
