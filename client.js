window.__ModuleLoader__.load({
  id: 'dsh-dplan',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { createPortal } = require('react-dom')

    const css = `
      .dsh-dplan-chip{border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);border:0;cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:3px 6px;font:inherit;font-size:12px;line-height:20px}
      @media (hover:hover){.dsh-dplan-chip:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}}
      .dsh-dplan-chip:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-dplan-pop{position:absolute;bottom:calc(100% + 8px);left:0;z-index:1000;width:290px;box-sizing:border-box;padding:12px;border-radius:10px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 6px 20px rgba(0,0,0,.22);font:13px/1.4 system-ui,sans-serif}
      .dsh-dplan-row{display:flex;align-items:center;gap:8px;min-width:0}
      .dsh-dplan-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-dplan-muted{color:var(--dsw-alias-label-secondary);font-size:12px}
      .dsh-dplan-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
      .dsh-dplan-btn{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:4px 8px;cursor:pointer;font:inherit;font-size:12px}
      .dsh-dplan-btn:hover{background:var(--dsw-alias-bg-layer-2)}
      .dsh-dplan-auto{animation:dsh-dplan-pulse 1.4s ease-in-out infinite}
      @keyframes dsh-dplan-pulse{0%,100%{opacity:1}50%{opacity:.4}}
      @media (prefers-reduced-motion: reduce){.dsh-dplan-auto{animation:none}}
      .dsh-dplan-human{margin-top:8px;padding:8px;border-radius:6px;background:var(--dsw-alias-state-warn-secondary,var(--dsw-alias-bg-layer-1));font-size:12px}
      .dsh-dplan-human-item{margin-top:4px}
    `

    function Ring({ done, total }) {
      const r = 7
      const c = 2 * Math.PI * r
      const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0
      return h('svg', { width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': true },
        h('circle', { cx: 10, cy: 10, r, fill: 'none', stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 2 }),
        h('circle', {
          cx: 10, cy: 10, r, fill: 'none', stroke: 'var(--dsw-alias-brand-primary)', strokeWidth: 2,
          strokeDasharray: `${c * ratio} ${c}`, strokeLinecap: 'round', transform: 'rotate(-90 10 10)',
        }),
      )
    }

    function HandIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', {
          fill: 'var(--dsw-alias-state-success-primary)',
          d: 'M8 11V5a1.5 1.5 0 0 1 3 0v5h1V4a1.5 1.5 0 0 1 3 0v6h1V6a1.5 1.5 0 0 1 3 0v8.5c0 4-2.6 6.5-6.4 6.5h-1.1c-2 0-3.6-.8-4.8-2.3L4 14.5a1.5 1.5 0 0 1 2.3-1.9L8 14v-3z',
        }),
      )
    }

    function AutoIcon({ active }) {
      return h('svg', {
        width: 17, height: 17, viewBox: '0 0 24 24', 'aria-hidden': true,
        className: active ? 'dsh-dplan-auto' : undefined,
      },
        h('path', { fill: 'var(--dsw-alias-state-error-primary)', d: 'M12 3 4 7v5c0 5 3.4 8.3 8 9.5 4.6-1.2 8-4.5 8-9.5V7l-8-4zm-3 7h6v2H9v-2zm0 4h6v2H9v-2z' }),
      )
    }

    function Chip(props) {
      const sessionId = String(props.sessionId ?? '')
      const [snap, setSnap] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [position, setPosition] = React.useState(null)
      const anchorRef = React.useRef(null)
      const popoverRef = React.useRef(null)
      React.useEffect(() => {
        let alive = true
        let controller = null
        const load = async () => {
          if (sessionId === '') return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          controller?.abort()
          controller = new AbortController()
          try {
            const response = await fetch(`/dplan/api?sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal })
            const json = await response.json()
            if (alive) setSnap(json?.payload ?? { bound: false })
          } catch {
            // Keep the last snapshot on a transient network error.
          }
        }
        load()
        const timer = setInterval(load, open ? 5000 : 15000)
        const onVisible = () => { if (document.visibilityState !== 'hidden') load() }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
          controller?.abort()
        }
      }, [sessionId, open])

      React.useEffect(() => {
        if (!open) return undefined
        const place = () => {
          const rect = anchorRef.current?.getBoundingClientRect()
          if (!rect || typeof window === 'undefined') return
          const width = Math.min(290, window.innerWidth - 16)
          const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
          const above = rect.top > 250
          setPosition(above
            ? { left, width, bottom: window.innerHeight - rect.top + 8 }
            : { left, width, top: rect.bottom + 8 })
        }
        const onPointer = (event) => {
          if (anchorRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        document.addEventListener('pointerdown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
          document.removeEventListener('pointerdown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      if (!snap?.bound) return null
      const progress = snap.progress ?? { done: 0, total: 0, percent: null }
      const auto = snap.mode === 'auto'
      const waiting = Number(snap.waitingHuman ?? 0)
      const errorCount = Number(snap.errors ?? 0)
      const modeLabel = auto ? 'авторежим' : 'ручной режим'
      const progressLabel = progress.total > 0 ? `${progress.done}/${progress.total}, ${progress.percent ?? 0}%` : 'фич пока нет'
      const label = `dsh-dplan: план P${snap.planId} «${snap.title ?? ''}», ${progressLabel}, ${modeLabel}${waiting > 0 ? `, ждут человека: ${waiting}` : ''}${errorCount > 0 ? `, ошибок: ${errorCount}` : ''}`
      const run = (line) => {
        const actions = props.inputActions
        if (actions?.setDraft && actions?.submit) {
          actions.setDraft(line)
          actions.submit()
          setOpen(false)
          setTimeout(() => {
            fetch(`/dplan/api?sessionId=${encodeURIComponent(sessionId)}`).then((r) => r.json()).then((j) => setSnap(j?.payload ?? snap)).catch(() => {})
          }, 700)
        }
      }

      const waitingCount = waiting + errorCount
      const requiresHuman = Array.isArray(snap.requiresHuman) ? snap.requiresHuman : []
      const popover = open && typeof document !== 'undefined' ? createPortal(h('div', {
        ref: popoverRef,
        className: 'dsh-dplan-pop',
        role: 'dialog',
        'aria-label': 'План dsh-dplan',
        style: {
          position: 'fixed',
          left: position?.left ?? 8,
          top: position?.top ?? 'auto',
          bottom: position?.bottom ?? 'auto',
          width: position?.width ?? 290,
        },
      },
        h('div', { className: 'dsh-dplan-row' },
          h('span', { className: 'dsh-dplan-title' }, `P${snap.planId} · ${snap.title ?? ''}`),
          auto ? h(AutoIcon, { active: true }) : h(HandIcon, null),
        ),
        h('div', { className: 'dsh-dplan-muted', style: { marginTop: 4 } },
          `${progressLabel} · ${modeLabel}${snap.approved === false ? ' · план не одобрен' : ''}`),
        h('div', { className: 'dsh-dplan-muted', style: { marginTop: 4 } },
          `Очередь: ${snap.queue ?? 0}${waiting > 0 ? ` · ждут человека: ${waiting}` : ''}${errorCount > 0 ? ` · ошибок: ${errorCount}` : ''}`),
        snap.gates
          ? h('div', { className: 'dsh-dplan-muted', style: { marginTop: 4 } },
            `Авто-гейты: build ${snap.gates.auto?.build ?? 0}/accept ${snap.gates.auto?.accept ?? 0}`)
          : null,
        snap.gates
          ? h('div', { className: 'dsh-dplan-muted' },
            `Ручные команды: Γ1 ${snap.gates.manual?.g1 ?? 0}/Γ2 ${snap.gates.manual?.g2 ?? 0} · парковки Γ1 ${snap.gates.parks?.g1 ?? 0}/Γ2 ${snap.gates.parks?.g2 ?? 0}`)
          : null,
        h('div', { className: 'dsh-dplan-muted' },
          `Парковок всего: ${snap.parkSummary?.total ?? 0} · TRANSPORT: ${snap.transport?.total ?? 0} · параллельность: ${snap.parallelism?.maxParallelFeatures ?? 1}`),
        snap.stopReason
          ? h('div', { className: 'dsh-dplan-human', role: 'status' },
            h('div', { style: { fontWeight: 600 } }, `Остановка: ${snap.stopReason}`),
            snap.pausedReason ? h('div', { className: 'dsh-dplan-muted' }, snap.pausedReason) : null,
            snap.stopAction ? h('div', null, `Действие: ${snap.stopAction}`) : null)
          : null,
        Array.isArray(snap.advisories) && snap.advisories.length > 0
          ? h('div', { className: 'dsh-dplan-muted', style: { marginTop: 4 } },
            `Advisory: ${snap.advisories.length} (не блокируют auto)`)
          : null,
        requiresHuman.length > 0
          ? h('div', { className: 'dsh-dplan-human', role: 'status' },
            h('div', { style: { fontWeight: 600 } }, `Требует человека: ${requiresHuman.length}`),
            ...requiresHuman.map((item) => h('div', { key: item.featureId, className: 'dsh-dplan-human-item' },
              h('div', null, `${item.featureId}${item.parkCode ? ` · ${item.parkCode}` : ''}${item.parkKind ? ` · ${item.parkKind}` : ''}`),
              h('div', { className: 'dsh-dplan-muted' }, item.reason || 'нужно решение'),
              h('div', null, `Действие: ${item.action}`))))
          : null,
        h('div', { className: 'dsh-dplan-actions' },
          h('button', { type: 'button', className: 'dsh-dplan-btn', onClick: () => run('/dplan status') }, 'Статус'),
          auto
            ? h('button', { type: 'button', className: 'dsh-dplan-btn', onClick: () => run('/dplan manual') }, 'Ручной режим')
            : h('button', { type: 'button', className: 'dsh-dplan-btn', onClick: () => run('/dplan auto') }, 'Авто'),
        ),
      ), document.body) : null

      return h('div', { style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          ref: anchorRef,
          type: 'button', className: 'dsh-dplan-chip', title: label, 'aria-label': label,
          'aria-expanded': open, 'aria-haspopup': 'dialog', onClick: () => setOpen(!open),
        },
          h(Ring, { done: progress.done, total: progress.total }),
          h('span', null, `P${snap.planId}`),
          progress.total > 0 ? h('span', { className: 'dsh-dplan-muted' }, `${progress.done}/${progress.total}`) : null,
          auto ? h(AutoIcon, { active: true }) : h(HandIcon, null),
          waitingCount > 0 ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontWeight: 700 } }, `!${waitingCount}`) : null,
        ),
        popover,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          let owned = false
          if (!document.getElementById('dsh-dplan-chip-css')) {
            const style = document.createElement('style')
            style.id = 'dsh-dplan-chip-css'
            style.textContent = css
            document.head.appendChild(style)
            owned = true
          }
          return () => {
            if (owned) document.getElementById('dsh-dplan-chip-css')?.remove()
          }
        }, 'dsh-dplan: chip styles')
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-dplan-status',
          order: 7,
        }, Chip))
      },
      __chip: { Ring, HandIcon, AutoIcon },
    }
  },
})
