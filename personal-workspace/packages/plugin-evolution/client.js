window.__ModuleLoader__.load({
  id: '@local/plugin-evolution',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useRef, useState } = React

    const PANEL_KEY = 'evolution'
    const STATUS_URL = '/evolution/status'
    const ITEM_URL = '/evolution/item'
    const CONFIG_URL = '/evolution/config'
    const EXPORT_URL = '/evolution/export'
    const REVIEW_BASE = '/report/interaction-review/'
    const MAX_IMAGES = 6
    const LIST_PAGE = 6
    const MAX_IMAGE_BYTES = 6 * 1024 * 1024
    const IMAGE_TYPES = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
    }

    const { C, styles: BASE_STYLES, css: BASE_CSS, Section, Switch, PathList, AddRow, Notice } = createPanelUI(React)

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

    function postJson(url, body) {
      return callJson(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? '{}' : JSON.stringify(body),
      })
    }

    let issueWarm = null
    const issueWarmPromise = callJson(STATUS_URL).then(result => {
      if (result?.ok && !issueWarm) issueWarm = result
      return issueWarm
    }).catch(() => null)
    let reviewWarm = null
    const reviewWarmPromise = callJson(REVIEW_BASE + 'status').then(result => {
      if (result?.ok && !reviewWarm) reviewWarm = result
      return reviewWarm
    }).catch(() => null)

    function when(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const now = new Date()
      const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
      if (date.toDateString() === now.toDateString()) return '今天 ' + clock
      const tomorrow = new Date(now)
      tomorrow.setDate(tomorrow.getDate() + 1)
      if (date.toDateString() === tomorrow.toDateString()) return '明天 ' + clock
      return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + clock
    }

    function dateParts(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return null
      const shifted = new Date(date.getTime() + 8 * 3_600_000)
      return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
        day: shifted.getUTCDate(),
      }
    }

    function dateLabel(parts, withYear = true) {
      return (withYear ? parts.year + '年' : '') + parts.month + '月' + parts.day + '日'
    }

    function reviewTitle(item) {
      const start = dateParts(item.range?.start)
      const end = dateParts(item.range?.end)
      if (!start || !end) return item.title || 'AI 使用复盘'
      const label = { weekly: '周复盘', monthly: '月复盘', interval: '区间复盘' }[item.period] || '复盘'
      return dateLabel(start) + ' – ' + dateLabel(end, end.year !== start.year) + ' ' + label
    }

    function readImage(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve({ name: file.name, mime: file.type, data: String(reader.result || '') })
        reader.onerror = () => reject(new Error('无法读取截图'))
        reader.readAsDataURL(file)
      })
    }

    function pastedImageName(type, index) {
      const now = new Date()
      const pad = value => String(value).padStart(2, '0')
      const stamp = [
        now.getFullYear(),
        pad(now.getMonth() + 1),
        pad(now.getDate()),
      ].join('') + '-' + [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join('')
      return `截图-${stamp}-${index + 1}.${IMAGE_TYPES[type] || 'png'}`
    }

    function Workbench() {
      const [tab, setTab] = useState('project')
      const [actions, setActions] = useState({})
      const tabRefs = useRef({})
      const actionRef = useRef(null)
      const primaryRef = useRef(null)
      const tabs = [['project', '项目问题'], ['review', 'AI 使用复盘']]
      const subtitles = {
        project: '记录问题、想法和截图，之后按需集中处理',
        review: '按时间回顾与 AI 的协作方式',
      }
      const registerAction = useCallback((key, action) => {
        setActions(current => {
          if (!action) {
            if (!current[key]) return current
            const next = { ...current }
            delete next[key]
            return next
          }
          return { ...current, [key]: action }
        })
      }, [])
      const moveTab = (event, key) => {
        const current = tabs.findIndex(([value]) => value === key)
        let index = current
        if (event.key === 'ArrowRight') index = (current + 1) % tabs.length
        else if (event.key === 'ArrowLeft') index = (current - 1 + tabs.length) % tabs.length
        else if (event.key === 'Home') index = 0
        else if (event.key === 'End') index = tabs.length - 1
        else return
        event.preventDefault()
        const next = tabs[index][0]
        setTab(next)
        requestAnimationFrame(() => tabRefs.current[next]?.focus())
      }
      const fallback = tab === 'project'
        ? { label: '记录问题', disabled: true, onClick: null }
        : { label: '开始复盘', disabled: true, onClick: null }
      const action = actions[tab] || fallback
      actionRef.current = action
      return h('div', { style: S.root, className: 'pw-panel pw-evo' },
        h('style', null, BASE_CSS + EVO_CSS),
        h('div', { style: S.shell, className: 'pw-panel-shell' },
          h('header', { style: S.header },
            h('div', { style: S.headerTop },
              h('h1', { style: S.title }, '改进'),
              h('div', { style: S.headerActions },
                action.controls || null,
                h('button', {
                  ref: primaryRef,
                  id: 'pw-evo-primary',
                  type: 'button',
                  style: action.disabled ? S.primaryDisabled : S.primary,
                  disabled: action.disabled,
                  onClick: () => actionRef.current?.onClick?.(),
                }, action.label))),
            h('div', { style: S.subtitle }, subtitles[tab])),
          h('div', { role: 'tablist', 'aria-label': '改进类型', style: S.tabs },
            tabs.map(([key, label]) =>
              h('button', {
                key,
                type: 'button',
                role: 'tab',
                id: 'pw-evo-tab-' + key,
                ref: node => { tabRefs.current[key] = node },
                tabIndex: tab === key ? 0 : -1,
                'aria-selected': tab === key,
                'aria-controls': 'pw-evo-panel-' + key,
                className: 'pw-evo-tab',
                'data-on': tab === key,
                style: { ...S.tab, ...(tab === key ? S.tabOn : {}) },
                onClick: () => setTab(key),
                onKeyDown: event => moveTab(event, key),
              }, label))),
          h('div', {
            id: 'pw-evo-panel-project',
            role: 'tabpanel',
            'aria-labelledby': 'pw-evo-tab-project',
            hidden: tab !== 'project',
            style: S.page,
          }, h(ProjectIssues, { registerAction, primaryRef })),
          h('div', {
            id: 'pw-evo-panel-review',
            role: 'tabpanel',
            'aria-labelledby': 'pw-evo-tab-review',
            hidden: tab !== 'review',
            style: S.page,
          }, h(AIReview, { active: tab === 'review', registerAction, primaryRef }))))
    }

    function ProjectIssues({ registerAction, primaryRef }) {
      const [status, setStatus] = useState(issueWarm)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [composer, setComposer] = useState(null)
      const [previews, setPreviews] = useState([])
      const [keepAttachments, setKeepAttachments] = useState([])
      const [confirmRemove, setConfirmRemove] = useState(null)
      const [visible, setVisible] = useState(LIST_PAGE)
      const sequence = useRef(0)
      const alive = useRef(true)
      const writing = useRef(false)
      const previewsRef = useRef([])
      const openNewRef = useRef(null)
      const returnFocusRef = useRef(null)

      useEffect(() => {
        previewsRef.current = previews
      }, [previews])

      useEffect(() => () => {
        alive.current = false
        ++sequence.current
        for (const preview of previewsRef.current) URL.revokeObjectURL(preview.url)
      }, [])

      useEffect(() => {
        if (status) return undefined
        let cancelled = false
        issueWarmPromise.then(result => {
          if (!cancelled && alive.current && result) setStatus(result)
        })
        return () => { cancelled = true }
      }, [status])

      const load = useCallback(async () => {
        const current = ++sequence.current
        const result = await callJson(STATUS_URL)
        if (!alive.current || current !== sequence.current) return
        if (!result.ok) {
          setError('读取问题卡片失败：' + (result.error || '请重试'))
          return
        }
        issueWarm = result
        setStatus(result)
        setError('')
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const composerOpen = Boolean(composer)
      useLayoutEffect(() => {
        registerAction('project', {
          label: busy ? '处理中…' : '记录问题',
          disabled: Boolean(busy) || composerOpen,
          onClick: () => openNewRef.current?.(),
        })
      }, [registerAction, busy, composerOpen])
      useEffect(() => () => registerAction('project', null), [registerAction])

      const clearPreviews = () => {
        for (const preview of previewsRef.current) URL.revokeObjectURL(preview.url)
        previewsRef.current = []
        setPreviews([])
      }

      const focusReturn = () => {
        requestAnimationFrame(() => {
          const target = returnFocusRef.current
          if (target?.isConnected && !target.disabled) target.focus({ preventScroll: true })
          else primaryRef.current?.focus({ preventScroll: true })
        })
      }

      const closeComposer = () => {
        if (writing.current) return
        clearPreviews()
        setComposer(null)
        setKeepAttachments([])
        setError('')
        focusReturn()
      }

      const openNew = () => {
        returnFocusRef.current = primaryRef.current
        clearPreviews()
        setKeepAttachments([])
        setConfirmRemove(null)
        setError('')
        setNotice('')
        setComposer({ id: '', title: '', area: '', body: '', existing: [] })
      }

      openNewRef.current = openNew

      const openEdit = (item, trigger) => {
        returnFocusRef.current = trigger || primaryRef.current
        clearPreviews()
        setKeepAttachments((item.attachments || []).map(attachment => attachment.id))
        setConfirmRemove(null)
        setError('')
        setNotice('')
        setComposer({
          id: item.id,
          title: item.title || '',
          area: item.area || '',
          body: item.body || '',
          existing: item.attachments || [],
        })
      }

      const addImages = files => {
        const candidates = Array.from(files || [])
        const incoming = candidates.filter(file => IMAGE_TYPES[String(file.type || '').toLowerCase()])
        if (!incoming.length) {
          if (candidates.length) setError('只支持 PNG、JPEG、WebP 或 GIF 图片')
          return
        }
        const unsupported = incoming.length < candidates.length
        const retained = composer?.existing?.filter(attachment => keepAttachments.includes(attachment.id)).length || 0
        const available = MAX_IMAGES - retained - previews.length
        if (available <= 0) {
          setError(`最多保留 ${MAX_IMAGES} 张截图`)
          return
        }
        const chosen = incoming.slice(0, available)
        if (chosen.length < incoming.length) setError(`最多保留 ${MAX_IMAGES} 张截图`)
        else setError(unsupported ? '只支持 PNG、JPEG、WebP 或 GIF 图片' : '')
        const oversized = chosen.find(file => file.size > MAX_IMAGE_BYTES)
        if (oversized) {
          setError('单张截图不能超过 6 MB')
          return
        }
        const next = chosen.map(file => ({ file, url: URL.createObjectURL(file) }))
        setPreviews(current => {
          const merged = [...current, ...next]
          previewsRef.current = merged
          return merged
        })
      }

      const pasteImages = event => {
        const clipboard = event.clipboardData
        if (!clipboard) return
        const itemFiles = Array.from(clipboard.items || [])
          .filter(item => item.kind === 'file' && IMAGE_TYPES[item.type])
          .map(item => item.getAsFile())
          .filter(Boolean)
        const files = itemFiles.length
          ? itemFiles
          : Array.from(clipboard.files || []).filter(file => IMAGE_TYPES[file.type])
        if (!files.length) return
        event.preventDefault()
        addImages(files.map((file, index) => {
          const unnamed = !file.name || /^image\.(png|jpe?g|webp|gif)$/i.test(file.name)
          return unnamed
            ? new File([file], pastedImageName(file.type, index), { type: file.type })
            : file
        }))
      }

      const removePreview = index => {
        setPreviews(current => {
          const target = current[index]
          if (target) URL.revokeObjectURL(target.url)
          const next = current.filter((_, position) => position !== index)
          previewsRef.current = next
          return next
        })
      }

      const save = async event => {
        event.preventDefault()
        if (!composer || writing.current) return
        if (!composer.title.trim()) {
          setError('请填写问题标题')
          return
        }
        writing.current = true
        setBusy('save')
        setError('')
        setNotice('')
        try {
          const images = await Promise.all(previews.map(preview => readImage(preview.file)))
          const result = await postJson(ITEM_URL, {
            action: 'save',
            id: composer.id || undefined,
            title: composer.title,
            area: composer.area,
            body: composer.body,
            keepAttachments,
            images,
          })
          if (!result.ok) {
            setError(result.error || '保存失败，请重试')
            return
          }
          clearPreviews()
          setComposer(null)
          setKeepAttachments([])
          await load()
          focusReturn()
        } catch (saveError) {
          setError(String(saveError.message || saveError))
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const remove = async id => {
        if (writing.current) return
        writing.current = true
        setBusy('remove:' + id)
        setError('')
        setNotice('')
        try {
          const result = await postJson(ITEM_URL, { action: 'remove', id })
          if (!result.ok) {
            setError(result.error || '移除失败，请重试')
            return
          }
          setConfirmRemove(null)
          await load()
          requestAnimationFrame(() => primaryRef.current?.focus({ preventScroll: true }))
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const configureRoot = async value => {
        if (writing.current) return '当前操作尚未完成'
        writing.current = true
        setBusy('config')
        setError('')
        setNotice('')
        try {
          const result = await postJson(CONFIG_URL, { issueRoot: value })
          if (!alive.current) return '保存位置未更新'
          if (!result.ok) return result.error || '保存位置未更新'
          issueWarm = result
          setStatus(result)
          return ''
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const exportItems = async () => {
        if (busy || writing.current) return
        writing.current = true
        setBusy('export')
        setError('')
        try {
          const result = await postJson(EXPORT_URL)
          if (!result.ok) {
            setError(result.error || '导出失败')
            return
          }
          setNotice('问题清单：' + result.path)
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const items = status?.items || []
      const visibleItems = items.slice(0, visible)
      const disabled = Boolean(busy)
      const existing = composer?.existing?.filter(attachment => keepAttachments.includes(attachment.id)) || []
      const renderImageTile = (key, src, name, onRemove) => h('div', {
        key,
        style: S.imageTile,
        className: 'pw-evo-image-tile',
      },
        h('img', { src, alt: name, style: S.image }),
        h('button', {
          type: 'button',
          className: 'pw-evo-image-remove',
          style: S.imageRemove,
          'aria-label': '移除截图 ' + name,
          disabled,
          onClick: onRemove,
        },
        h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true, focusable: 'false' },
          h('path', { d: 'M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }))))
      return h(React.Fragment, null,
        h(Notice, { note: error ? { tone: 'err', text: error } : notice ? { tone: 'ok', text: notice } : null }),
        h(Section, {
          title: '问题记录',
          badge: status ? String(items.length) : null,
          tools: h('button', { type: 'button', style: S.ghost, disabled: disabled || !items.length, onClick: exportItems }, busy === 'export' ? '导出中…' : '导出清单'),
          body: h(React.Fragment, null,
            composer ? h('form', {
              style: S.composer,
              onSubmit: save,
              onPaste: pasteImages,
              'aria-label': composer.id ? '编辑问题卡片' : '记录问题卡片',
            },
              h('div', { style: S.formGrid },
                h('label', { style: S.label }, '标题',
                  h('input', {
                    autoFocus: true,
                    'aria-label': '问题标题',
                    maxLength: 160,
                    style: S.textInput,
                    value: composer.title,
                    disabled,
                    onChange: event => setComposer({ ...composer, title: event.target.value }),
                  })),
                h('label', { style: S.label }, '项目或板块',
                  h('input', {
                    'aria-label': '项目或板块',
                    maxLength: 80,
                    placeholder: '可留空',
                    style: S.textInput,
                    value: composer.area,
                    disabled,
                    onChange: event => setComposer({ ...composer, area: event.target.value }),
                  }))),
              h('div', { style: S.description },
                h('div', { style: S.descriptionHead },
                  h('label', { htmlFor: 'pw-evo-issue-body', style: S.labelText }, '问题描述'),
                  h('span', { style: S.attachmentHint }, '可直接粘贴截图')),
                h('textarea', {
                  id: 'pw-evo-issue-body',
                  'aria-label': '问题描述',
                  maxLength: 6000,
                  rows: 3,
                  style: S.textarea,
                  value: composer.body,
                  disabled,
                  onChange: event => setComposer({ ...composer, body: event.target.value }),
                })),
              existing.length || previews.length
                ? h('div', { style: S.attachments, className: 'pw-evo-shot-zone' },
                  h('div', { style: S.imageGrid },
                    existing.map(attachment => renderImageTile(
                      attachment.id,
                      attachment.url,
                      attachment.name,
                      () => setKeepAttachments(current => current.filter(id => id !== attachment.id)),
                    )),
                    previews.map((preview, index) => renderImageTile(
                      preview.url,
                      preview.url,
                      preview.file.name,
                      () => removePreview(index),
                    ))))
                : null,
              h('div', { style: S.formActions },
                h('button', { type: 'button', style: S.ghost, disabled, onClick: closeComposer }, '取消'),
                h('button', {
                  type: 'submit',
                  style: disabled || !composer.title.trim() ? S.toolPrimaryDisabled : S.toolPrimary,
                  disabled: disabled || !composer.title.trim(),
                }, busy === 'save' ? '保存中…' : '保存卡片')))
              : null,
            status?.errors?.length
              ? h('div', { role: 'alert', style: S.issues }, `${status.errors.length} 张卡片无法读取，原文件已保留`)
              : null,
            !status
              ? h('div', { style: S.empty, role: 'status' }, '正在读取问题卡片…')
              : !items.length
                ? h('div', { style: S.empty }, '还没有记录。问题、想法或截图都可以先放在这里。')
                : h('div', { style: S.cards, className: 'pw-evo-issue-list' }, visibleItems.map(item => h('article', {
                  key: item.id,
                  style: S.card,
                  className: 'pw-evo-issue-item',
                  'aria-label': item.title,
                },
                h('div', { style: S.cardHead },
                  h('div', { style: S.cardHeading },
                    item.area ? h('span', { style: S.area }, item.area) : null,
                    h('h3', { style: S.cardTitle }, item.title)),
                  h('span', { style: S.cardDate }, when(item.createdAt))),
                item.body ? h('div', { style: S.cardBody }, item.body) : null,
                item.attachments?.length
                  ? h('div', { style: S.cardImages },
                    item.attachments.map(attachment => h('a', {
                      key: attachment.id,
                      href: attachment.url,
                      target: '_blank',
                      rel: 'noreferrer',
                      style: S.cardImageLink,
                      'aria-label': '查看截图 ' + attachment.name,
                    }, h('img', { src: attachment.url, alt: attachment.name, loading: 'lazy', decoding: 'async', style: S.cardImage }))))
                  : null,
                h('div', { style: S.cardActions },
                  confirmRemove === item.id
                    ? h(React.Fragment, null,
                      h('span', { style: S.confirmText }, '移除这张卡片？'),
                      h('button', { type: 'button', style: S.smallGhost, disabled, onClick: () => setConfirmRemove(null) }, '取消'),
                      h('button', { type: 'button', style: { ...S.smallGhost, color: C.err }, disabled, onClick: () => remove(item.id) }, '确认移除'))
                    : h(React.Fragment, null,
                      h('button', { type: 'button', style: S.smallGhost, disabled, onClick: event => openEdit(item, event.currentTarget) }, '编辑'),
                      h('button', { type: 'button', style: S.smallGhost, disabled, onClick: () => setConfirmRemove(item.id) }, '移除')))))),
            h(ListMore, {
              loaded: items.length,
              total: items.length,
              visible,
              page: LIST_PAGE,
              onVisible: setVisible,
            })
          ),
        }),
        h(SettingsSection, {
          placeholder: '填写问题卡片保存位置',
          path: status?.issueRoot,
          ready: Boolean(status),
          busy: disabled,
          onSave: configureRoot,
        }))
    }

    function ReviewDocument({ text }) {
      return h('div', { style: S.reviewText }, text.split('\n').map((line, index) => {
        const heading = /^(#{1,3})\s+(.+)/.exec(line)
        if (heading) {
          return h(heading[1].length === 1 ? 'h3' : 'h4', {
            key: index,
            style: {
              fontSize: heading[1].length === 1 ? 18 : 14,
              margin: heading[1].length === 1 ? '0 0 10px' : '18px 0 6px',
            },
          }, heading[2])
        }
        return line
          ? h('p', { key: index, style: S.reviewLine }, line.replace(/\*\*([^*]+)\*\*/g, '$1'))
          : null
      }))
    }

    function ListMore({ loaded, total, visible, page, onVisible }) {
      if (!loaded || total <= page) return null
      const remaining = Math.max(0, loaded - visible)
      return h('div', { style: S.listMore },
        remaining > 0
          ? h('button', {
              type: 'button',
              style: S.smallGhost,
              onClick: () => onVisible(Math.min(loaded, visible + page)),
            }, `显示更多（剩余 ${remaining} 条）`)
          : null,
        visible > page
          ? h('button', { type: 'button', style: S.smallGhost, onClick: () => onVisible(page) }, '收起')
          : null,
        remaining === 0 && total > loaded
          ? h('span', { style: S.listMoreNote }, `仅显示最近 ${loaded} 条，共 ${total} 条`)
          : null)
    }

    function AIReview({ active, registerAction, primaryRef }) {
      const [view, setView] = useState(reviewWarm)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [cronDraft, setCronDraft] = useState(null)
      const [period, setPeriod] = useState('weekly')
      const [openId, setOpenId] = useState(null)
      const [confirmRemove, setConfirmRemove] = useState(null)
      const [visible, setVisible] = useState(LIST_PAGE)
      const sequence = useRef(0)
      const alive = useRef(true)
      const writing = useRef(false)
      const runRef = useRef(null)

      const load = useCallback(async () => {
        const current = ++sequence.current
        const result = await callJson(REVIEW_BASE + 'status')
        if (!alive.current || current !== sequence.current) return
        if (!result.ok) {
          setError(result.error === 'http-404' || result.error === 'invalid-response'
            ? '请启用报告插件以读取会话来源和生成复盘'
            : result.error || '读取复盘失败')
          return
        }
        reviewWarm = result
        setView(result)
        setConfirmRemove(current => current && result.results?.some(item => item.id === current) ? current : null)
        setError('')
      }, [])

      useEffect(() => () => {
        alive.current = false
        ++sequence.current
      }, [])

      useEffect(() => {
        if (view) return undefined
        let cancelled = false
        reviewWarmPromise.then(result => {
          if (!cancelled && alive.current && result) setView(result)
        })
        return () => { cancelled = true }
      }, [view])

      useEffect(() => {
        if (!active) return
        load()
        const timer = setInterval(() => {
          if (!writing.current) load()
        }, 15000)
        return () => clearInterval(timer)
      }, [active, load])

      const run = async () => {
        if (writing.current || !view) return
        writing.current = true
        ++sequence.current
        setBusy('generate')
        setError('')
        setNotice('')
        try {
          const result = await postJson(REVIEW_BASE + 'generate', { period })
          if (!alive.current) return
          if (!result.ok) {
            setError(result.error || '复盘失败，原有结果已保留')
            return
          }
          setOpenId(null)
          setConfirmRemove(null)
          setVisible(LIST_PAGE)
          await load()
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }
      runRef.current = run

      const remove = async id => {
        if (writing.current || !view) return
        writing.current = true
        ++sequence.current
        setBusy('remove:' + id)
        setError('')
        setNotice('')
        try {
          const result = await postJson(REVIEW_BASE + 'remove', { id })
          if (!alive.current) return
          if (!result.ok) {
            setError(result.error || '移除失败，请重试')
            return
          }
          setConfirmRemove(null)
          setOpenId(null)
          await load()
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const configure = async patch => {
        if (writing.current) return false
        writing.current = true
        ++sequence.current
        setBusy('config')
        setError('')
        setNotice('')
        try {
          const result = await postJson(REVIEW_BASE + 'config', patch)
          if (!alive.current) return false
          if (!result.ok) {
            const message = result.error || '保存设置失败'
            setError(message)
            return false
          }
          setCronDraft(null)
          reviewWarm = result
          setView(result)
          return true
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const configureRoot = async value => {
        if (!view || writing.current) return '当前操作尚未完成'
        writing.current = true
        ++sequence.current
        setBusy('config')
        setError('')
        setNotice('')
        try {
          const result = await postJson(REVIEW_BASE + 'config', { reviewsRoot: value })
          if (!alive.current) return '保存位置未更新'
          if (!result.ok) return result.error || '保存位置未更新'
          reviewWarm = result
          setView(result)
          return ''
        } finally {
          writing.current = false
          if (alive.current) setBusy('')
        }
      }

      const schedule = view?.schedule
      const results = view?.results || []
      const total = Number(view?.total) || results.length
      const visibleResults = results.slice(0, visible)
      const disabled = Boolean(busy || view?.running)
      useLayoutEffect(() => {
        registerAction('review', {
          label: busy === 'generate' || view?.running ? '复盘中…' : '开始复盘',
          disabled: disabled || !view,
          onClick: () => runRef.current?.(),
          controls: h('select', {
            'aria-label': '复盘时间范围',
            style: S.range,
            value: period,
            disabled: disabled || !view,
            onChange: event => setPeriod(event.target.value),
          },
          h('option', { value: 'weekly' }, '最近 7 天'),
          h('option', { value: 'monthly' }, '最近 30 天')),
        })
      }, [registerAction, busy, disabled, period, view])
      useEffect(() => () => registerAction('review', null), [registerAction])
      return h(React.Fragment, null,
        h(Notice, { note: error ? { tone: 'err', text: error } : notice ? { tone: 'ok', text: notice } : null }),
        view?.lastError ? h('div', { role: 'alert', style: S.issues }, '上次复盘未完成：' + view.lastError) : null,
        h(Section, {
          title: '复盘记录',
          badge: total ? String(total) : null,
          body: h(React.Fragment, null,
            !view
              ? h('div', { style: S.empty }, '正在读取复盘记录…')
              : !results.length
                ? h('div', { style: S.empty }, '每次运行会在这里保留一张复盘卡片')
                : h('div', { style: S.reviewList, className: 'pw-evo-review-list' }, visibleResults.map(item => {
                const expanded = openId === item.id
                const title = reviewTitle(item)
                return h('article', {
                  key: item.id,
                  style: S.reviewItem,
                  className: 'pw-evo-review-item',
                  'data-open': expanded,
                  'aria-label': title,
                },
                  h('button', {
                    type: 'button',
                    style: S.reviewToggle,
                    className: 'pw-evo-review-head',
                    'aria-expanded': expanded,
                    onClick: () => setOpenId(expanded ? null : item.id),
                  },
                  h('div', { style: S.cardHeading },
                    h('span', { style: S.reviewKind }, item.trigger === 'schedule' ? '定时' : '手动'),
                    h('h3', { style: S.cardTitle }, title)),
                  h('div', { style: S.cardMeta, className: 'pw-evo-card-meta' },
                    h('span', { style: S.cardDate }, when(item.generatedAt)),
                    h('span', { style: S.chevron, 'aria-hidden': true }, expanded ? '收起' : '展开'))),
                  h('div', {
                    className: 'pw-evo-review-collapse',
                    'data-open': expanded,
                    'aria-hidden': !expanded,
                    inert: expanded ? undefined : '',
                  },
                  h('div', { className: 'pw-evo-review-collapse-inner' },
                    h('div', { style: S.reviewBody },
                      h('div', { style: S.reviewMeta }, `会话 ${item.sessions || 0} · ${item.turns || 0} 轮`),
                      item.sampled || item.incomplete
                        ? h('div', { style: S.issues }, [
                          item.sampled ? '会话较多，本次基于部分摘录复盘' : '',
                          item.incomplete ? '部分来源读取失败，复盘可能不完整' : '',
                        ].filter(Boolean).join('；'))
                        : null,
                      h(ReviewDocument, { text: item.text }),
                      item.references?.length
                        ? h('details', { style: S.references },
                          h('summary', { style: S.detailSummary }, '会话依据'),
                          item.references.map(reference => h('div', {
                            key: reference.number,
                            style: S.reference,
                          },
                          '会话 ', reference.number, ' · ', reference.source, ' · ', reference.title || reference.id,
                          reference.origin === 'unknown' ? '（历史来源不明确，仅供背景参考）' : '')))
                        : null,
                      h('div', { style: S.reviewActions },
                        confirmRemove === item.id
                          ? h(React.Fragment, null,
                            h('span', { style: S.confirmText }, '移除这张复盘？'),
                            h('button', { type: 'button', style: S.smallGhost, disabled, onClick: () => setConfirmRemove(null) }, '取消'),
                            h('button', { type: 'button', style: { ...S.smallGhost, color: C.err }, disabled, onClick: () => remove(item.id) }, busy === 'remove:' + item.id ? '移除中…' : '确认移除'))
                          : h('button', { type: 'button', style: S.smallGhost, disabled, onClick: () => setConfirmRemove(item.id) }, '移除'))))))
                })),
            h(ListMore, {
              loaded: results.length,
              total,
              visible,
              page: LIST_PAGE,
              onVisible: setVisible,
            })
          ),
        }),
        h(SettingsSection, {
          placeholder: '填写复盘保存位置',
          path: view?.reviewRoot,
          ready: Boolean(view),
          busy: disabled,
          error: view?.storageError,
          onSave: configureRoot,
          schedule: schedule ? h('div', { style: S.settingBlock },
            h('div', { style: S.settingHead },
              h('div', { style: S.settingTitleWrap },
                h('h3', { style: S.settingTitle }, '定时任务'),
                schedule.enabled && schedule.nextRunAt
                  ? h('span', { style: S.settingMeta }, '下次运行：' + when(schedule.nextRunAt))
                  : null),
              h('div', { style: S.settingTools },
                h('input', {
                  'aria-label': '复盘 cron 表达式',
                  style: S.cron,
                  value: cronDraft ?? schedule.cron,
                  disabled,
                  onChange: event => setCronDraft(event.target.value),
                  onBlur: event => {
                    const value = event.target.value.trim()
                    if (cronDraft !== null && value !== schedule.cron) configure({ cron: value })
                  },
                  onKeyDown: event => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                    if (event.key === 'Escape') setCronDraft(null)
                  },
                }),
                h(Switch, {
                  checked: schedule.enabled,
                  disabled,
                  label: '启用 AI 复盘定时任务',
                  onChange: () => configure({ enabled: !schedule.enabled }),
                }))))
            : h('div', { style: S.settingBlock },
              h('h3', { style: S.settingTitle }, '定时任务'),
              h('div', { style: S.empty }, '正在读取复盘设置…')),
        }))
    }

    function SettingsSection({ placeholder, path = '', ready, busy, error: externalError, onSave, schedule }) {
      const [draft, setDraft] = useState('')
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      const disabled = Boolean(busy || saving)

      const apply = async value => {
        if (disabled) return false
        setSaving(true)
        setError('')
        try {
          const failure = await onSave(value)
          if (failure) {
            setError(failure)
            return false
          }
          return true
        } catch (saveError) {
          setError(String((saveError && saveError.message) || saveError))
          return false
        } finally {
          setSaving(false)
        }
      }

      const add = async () => {
        const value = draft.trim()
        if (!value) {
          setError('请填写保存位置的绝对路径')
          return
        }
        if (value === path) {
          setError('该目录已是当前保存位置')
          return
        }
        if (await apply(value)) setDraft('')
      }

      return h(Section, {
        title: '设置',
        body: h('div', { style: S.settingsBody, className: 'pw-evo-settings' },
          h('div', { style: S.settingBlock },
            h('h3', { style: S.settingTitle }, '保存位置'),
            ready
              ? h(PathList, {
                  rows: path ? [{ path, onRemove: () => apply('') }] : [],
                  empty: '未设置保存位置',
                  busy: disabled,
                })
              : h('div', { style: S.empty }, '正在读取保存位置…'),
            h(AddRow, {
              value: draft,
              placeholder,
              busy: disabled || !ready,
              onChange: setDraft,
              onAdd: add,
            }),
            error || externalError
              ? h('div', { role: 'alert', style: S.storageError }, error || externalError)
              : null),
          schedule ? h(React.Fragment, null,
            h('div', { style: S.settingDivider }),
            schedule) : null),
      })
    }

    const S = {
      ...BASE_STYLES,
      tabs: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 2,
        padding: 3,
        borderRadius: 9,
        background: C.layer2,
        marginBottom: 20,
      },
      tab: {
        border: 0,
        background: 'transparent',
        color: C.dim,
        borderRadius: 6,
        padding: '0 14px',
        height: 28,
        fontSize: 12,
        fontFamily: 'inherit',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      tabOn: { background: C.base, color: C.text, fontWeight: 500, boxShadow: '0 1px 2px rgba(0,0,0,0.08)' },
      headerActions: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' },
      page: { minHeight: '560px', display: 'grid', alignContent: 'start' },
      settingsBody: { display: 'grid', gap: 0, minWidth: 0 },
      settingBlock: { display: 'grid', gap: 10, minWidth: 0 },
      settingDivider: { borderTop: '1px solid ' + C.border, margin: '20px 0' },
      settingHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px 16px', flexWrap: 'wrap', minWidth: 0 },
      settingTitleWrap: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0 },
      settingTitle: { margin: 0, fontSize: 13, fontWeight: 600, lineHeight: '22px' },
      settingMeta: { fontSize: 12, color: C.dim, lineHeight: '22px' },
      settingTools: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginLeft: 'auto' },
      cards: { display: 'grid' },
      reviewList: { display: 'grid' },
      listMore: { display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 10, flexWrap: 'wrap', paddingTop: 12 },
      listMoreNote: { fontSize: 12, color: C.dim, lineHeight: '20px' },
      reviewItem: { minWidth: 0, padding: '11px 0', borderTop: '1px solid ' + C.border },
      card: {
        minWidth: 0,
        padding: '16px 0',
        borderTop: '1px solid ' + C.border,
      },
      cardHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      cardHeading: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 },
      cardTitle: { margin: 0, fontSize: 15, fontWeight: 600, lineHeight: 1.5, overflowWrap: 'anywhere' },
      cardDate: { fontSize: 12, color: C.dim, whiteSpace: 'nowrap' },
      area: {
        fontSize: 12,
        color: C.dim,
        padding: '2px 7px',
        border: '1px solid ' + C.border,
        borderRadius: 999,
        background: C.base,
      },
      cardBody: { marginTop: 8, fontSize: 13, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      cardImages: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 8, marginTop: 12 },
      cardImageLink: { display: 'block', minWidth: 0, borderRadius: 9, overflow: 'hidden', border: '1px solid ' + C.border, background: C.base },
      cardImage: { display: 'block', width: '100%', height: 120, objectFit: 'cover' },
      cardActions: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap', marginTop: 10 },
      confirmText: { fontSize: 12, color: C.dim, marginRight: 2 },
      smallGhost: {
        ...BASE_STYLES.ghost,
        height: 30,
        padding: '0 11px',
      },
      toolPrimary: {
        ...BASE_STYLES.primary,
        height: 34,
        minWidth: 60,
        padding: '0 14px',
        fontSize: 12,
      },
      toolPrimaryDisabled: {
        ...BASE_STYLES.primaryDisabled,
        height: 34,
        minWidth: 60,
        padding: '0 14px',
        fontSize: 12,
      },
      storageError: {
        marginTop: 8,
        fontSize: 12,
        color: C.text,
        lineHeight: 1.7,
        overflowWrap: 'anywhere',
        borderLeft: '2px solid ' + C.err,
        paddingLeft: 8,
      },
      composer: {
        padding: '2px 0 20px',
        marginBottom: 0,
        borderBottom: '1px solid ' + C.border,
        display: 'grid',
        gap: 10,
      },
      formGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12 },
      label: { display: 'grid', gap: 6, fontSize: 12, color: C.dim },
      labelText: { fontSize: 12, color: C.dim, lineHeight: '20px' },
      description: { display: 'grid', gap: 6 },
      descriptionHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px 12px', flexWrap: 'wrap' },
      textInput: { ...BASE_STYLES.input, width: '100%', marginTop: 0 },
      textarea: {
        width: '100%',
        minWidth: 0,
        border: '1px solid ' + C.borderStrong,
        borderRadius: 8,
        background: C.base,
        color: C.text,
        padding: 10,
        fontSize: 13,
        lineHeight: 1.7,
        resize: 'vertical',
      },
      attachments: {
        display: 'grid',
        gap: 8,
        paddingTop: 2,
      },
      attachmentHint: { fontSize: 12, color: C.dim, lineHeight: '20px' },
      imageGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(130px,1fr))', gap: 8 },
      imageTile: { position: 'relative', minWidth: 0, borderRadius: 9, overflow: 'hidden', border: '1px solid ' + C.border, background: C.base },
      image: { display: 'block', width: '100%', height: 100, objectFit: 'cover' },
      imageRemove: {
        position: 'absolute',
        top: 6,
        right: 6,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 26,
        height: 26,
        padding: 0,
        border: '1px solid ' + C.border,
        borderRadius: '50%',
        background: C.base,
        color: C.dim,
        lineHeight: 1,
        boxShadow: '0 2px 6px rgba(0,0,0,0.12)',
        cursor: 'pointer',
      },
      formActions: { display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' },
      range: { ...BASE_STYLES.time, width: 124, paddingRight: 28 },
      detailSummary: { fontSize: 12, color: C.dim, cursor: 'pointer', width: 'fit-content' },
      issues: { fontSize: 12, color: C.text, lineHeight: 1.7, overflowWrap: 'anywhere', borderLeft: '2px solid ' + C.warn, paddingLeft: 8, margin: '10px 0' },
      reviewToggle: {
        width: '100%',
        padding: 0,
        border: 0,
        background: 'transparent',
        color: C.text,
        textAlign: 'left',
        cursor: 'pointer',
      },
      cardMeta: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      reviewKind: {
        fontSize: 11,
        color: C.dim,
        padding: '2px 7px',
        border: '1px solid ' + C.border,
        borderRadius: 999,
        background: C.base,
        flex: '0 0 auto',
      },
      chevron: { fontSize: 12, color: C.dim, flex: '0 0 auto' },
      reviewBody: {
        marginTop: 10,
        padding: 14,
        border: '1px solid ' + C.border,
        borderRadius: 10,
        background: C.layer1,
      },
      reviewMeta: { marginBottom: 8, fontSize: 12, color: C.dim },
      reviewText: { fontSize: 13, lineHeight: 1.85, overflowWrap: 'anywhere' },
      reviewLine: { margin: '6px 0', whiteSpace: 'pre-wrap' },
      reviewActions: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap', marginTop: 12 },
      references: { marginTop: 18 },
      reference: { paddingTop: 8, fontSize: 12, color: C.dim, lineHeight: 1.8, overflowWrap: 'anywhere' },
    }
    const EVO_CSS = [
      '.pw-evo [hidden]{display:none!important}',
      '.pw-evo .pw-evo-tab:hover{color:' + C.text + '}',
      '.pw-evo .pw-evo-issue-list>.pw-evo-issue-item:first-child{border-top:0;padding-top:2px}',
      '.pw-evo .pw-evo-review-head{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px}',
      '.pw-evo .pw-evo-review-list>.pw-evo-review-item:first-child{border-top:0}',
      '.pw-evo .pw-evo-review-collapse{display:grid;grid-template-rows:0fr;opacity:0;transition:grid-template-rows .2s ease,opacity .14s ease}',
      '.pw-evo .pw-evo-review-collapse[data-open="true"]{grid-template-rows:1fr;opacity:1}',
      '.pw-evo .pw-evo-review-collapse-inner{min-height:0;overflow:hidden}',
      '.pw-evo .pw-evo-image-tile .pw-evo-image-remove{opacity:0;pointer-events:none;transform:translateY(-2px) scale(.96);transition:opacity .14s ease,transform .14s ease,background .15s,border-color .15s,box-shadow .15s}',
      '.pw-evo .pw-evo-image-tile:hover .pw-evo-image-remove:not(:disabled),.pw-evo .pw-evo-image-tile:focus-within .pw-evo-image-remove:not(:disabled){opacity:1;pointer-events:auto;transform:none}',
      '.pw-evo .pw-evo-image-remove:hover:not(:disabled){background:' + C.layer2 + '}',
      '@media(hover:none){.pw-evo .pw-evo-image-tile .pw-evo-image-remove:not(:disabled){opacity:1;pointer-events:auto;transform:none}}',
      '.pw-evo .pw-evo-settings .pw-path-add-row{margin-top:0!important}',
      '@container (max-width:540px){.pw-evo .pw-evo-review-head{grid-template-columns:minmax(0,1fr)!important}.pw-evo .pw-evo-card-meta{grid-column:1;justify-content:flex-start!important}}',
    ].join('\n')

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
        ctx.slots.inject('workspace.nav.entry', () => ctx.slots.register({ name: 'workspace.nav.entry', id: PANEL_KEY, order: 60, label: '改进' }, () => null))
      },
    }
  },
})
