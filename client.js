window.__ModuleLoader__.load({
  id: 'u2chief',
  factory(require) {
    const { createElement: h, useEffect, useState, useRef, useSyncExternalStore } = require('react')
    const { MarkdownText } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const id = 'u2chief'
    const styles = `
      .u2chief-welcome {
        width: min(680px, calc(100% - 40px)); margin: auto; padding: 24px 0;
        color: var(--dsw-alias-label-primary); text-align: center; overflow: auto;
      }
      .u2chief-brand { display: flex; justify-content: center; align-items: center; gap: 7px;
        font-size: 20px; font-weight: 650; letter-spacing: -.6px; color: var(--dsw-alias-state-business-primary) }
      .u2chief-welcome h1 { font-size: clamp(23px, 3vw, 30px); font-weight: 600; margin: 18px 0 10px }
      .u2chief-welcome p { color: var(--dsw-alias-label-secondary); margin: 0; font-size: 14px; line-height: 1.65 }
      .u2chief-welcome form {
        border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 22px;
        margin: 28px 6px 12px; padding: 18px 15px 13px 20px; box-shadow: 0 3px 16px #10182809;
      }
      .u2chief-welcome form:focus-within { border-color: color-mix(in srgb, currentColor 30%, transparent) }
      .u2chief-welcome textarea { display: block; width: 100%; resize: none; color: inherit;
        background: none; border: none; outline: none; font: inherit; font-size: 16px; line-height: 1.6 }
      .u2chief-welcome button { display: grid; place-items: center; width: 34px; height: 34px; border: 0;
        margin-left: auto; color: white; border-radius: 50%; background: var(--dsw-alias-state-business-primary); cursor: pointer }
      .u2chief-controls { display: flex; gap: 8px; align-items: center }
      .u2chief-model { position: relative; max-width: 70%; color: var(--dsw-alias-label-secondary) }
      .u2chief-model select { cursor: pointer; max-width: 100%; font: inherit; font-size: 14px; color: inherit;
        background: transparent; appearance: none; padding: 7px 24px 7px 8px; border: 0; border-radius: 9px }
      .u2chief-model select:hover { background: var(--dsw-alias-interactive-bg-hover) }
      .u2chief-model svg { position: absolute; top: calc(50% - 7px); right: 6px; pointer-events: none }
      .u2chief-welcome button:disabled { opacity: .45; cursor: default }
    `
    const labels = {
      zh: {
        reload: '主会话仍在使用旧版工具。请完全退出 DSH 后重新打开。',
        model: '选择模型', undelivered: '本轮未能送达回复，请重试。',
        copy: '复制', copied: '已复制', code: '代码', wrap: '换行', unwrap: '取消换行', footnotes: '脚注',
        welcome: '今天想先安排什么？',
        scope: '告诉我项目和目标，我来核对资料、梳理优先级，跟进每个决定。',
        copyFailed: '复制失败，请手动选择文本。',
        placeholder: '说说你的目标，或把待办清单贴在这里…',
        send: '发送消息',
        sendError: '消息未送达，请检查连接和模型设置后重试。',
        opening: '正在打开主会话…',
        failed: '暂时无法打开主会话，请检查插件状态后重试。',
        missing: '原主会话未找到。请检查 DSH 的会话数据，原绑定已保留。',
        archived: '主会话已归档。请在 DSH 中恢复该会话后重试。',
        mismatch: '主会话的模式或目录已改变。为保护原对话，已停止打开。',
        retry: '重试',
      },
      en: {
        reload: 'The old toolset is still active. Quit DSH and reopen it.',
        model: 'Select model', undelivered: 'No reply delivered. Please retry.',
        copy: 'Copy', copied: 'Copied', code: 'Code', wrap: 'Wrap', unwrap: 'Unwrap', footnotes: 'Footnotes',
        welcome: 'What should we plan first?',
        scope: 'Name a project and a goal. I can check the details, prioritize work and track decisions.',
        copyFailed: 'Copy failed. Select the text to copy it manually.',
        placeholder: 'Describe your goal or paste a to-do list…',
        send: 'Send message',
        sendError: 'Message not sent. Check your connection and model settings.',
        opening: 'Opening your conversation…',
        failed: 'Could not open the conversation. Check the plugin and try again.',
        missing: 'The original session was not found. Check your DSH data. The binding is intact.',
        archived: 'Restore the archived conversation in DSH and try again.',
        mismatch: 'The session mode or directory changed. The original conversation has been preserved.',
        retry: 'Retry',
      },
    }

    // DSH passes individual events to view definitions without a session ID.
    // Match the actual objects in a Chief window, never seq/callId alone.
    function chiefEvents(ctx, opened) {
      const owned = new WeakSet()
      const windows = new WeakMap()
      const receipts = new WeakMap()
      let list, ids, lastOpened
      function sync() {
        const next = ctx.sessions.list.getSnapshot()
        if (list !== next || opened.current !== lastOpened) {
          list = next
          lastOpened = opened.current
          ids = new Set(Object.values(list.byId).filter(row => row.projectionValues?.agentPreset === id).map(row => row.id))
          if (lastOpened) ids.add(lastOpened)
        }
        for (const sessionId of ids) {
          const source = ctx.sessions.binding(sessionId)?.eventSource
          if (!source) continue
          const snapshot = source.getSnapshot()
          const previous = windows.get(source)
          if (previous?.revision === snapshot.revision) continue
          const change = snapshot.change
          const reset = !previous || previous.revision + 1 !== snapshot.revision || change.kind === 'replace' || change.kind === 'prepend'
          const entries = reset ? snapshot.entries : change.kind === 'settle-assistant'
            ? (change.entry ? [change.entry] : []) : change.entries
          const state = reset ? { pending: new Map() } : previous
          for (const { event } of entries) {
            owned.add(event)
            const { data } = event
            if (event.type === 'turn/start') {
              state.pending.clear()
              state.question = ''
              state.reminded = false
            } else if (event.type === 'user/message') {
              if (data.source.kind === 'user') {
                state.question = data.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
                state.reminded = false
                state.hasReply = false
              } else if (data.source.kind === 'u2chief-retry') state.reminded = true
            } else if (event.type === 'tool/call' && data.name === 'send_to_user') {
              state.pending.set(event.seq, event)
            } else if (event.type === 'tool/result') {
              const seq = event.sourceEventSeqs?.[0]
              const call = state.pending.get(seq)
              if (!call) continue
              state.pending.delete(seq)
              const delivery = data.meta?.u2chief
              if (data.error || data.message.isError !== false || data.message.source.kind !== 'tool' || !delivery ||
                  delivery.callId !== data.message.source.callId || delivery.callId !== call.data.callId ||
                  data.step !== call.data.step || data.turn !== call.data.turn ||
                  !Array.isArray(delivery.messages) || !delivery.messages.length ||
                  !delivery.messages.every(text => typeof text === 'string' && text.trim())) continue
              receipts.set(event, {
                messages: delivery.messages, quote: delivery.quote && state.question,
                continued: state.hasReply === true, time: event.time,
              })
              state.hasReply = true
              state.reminded = false
            } else if (event.type === 'turn/end' && state.reminded && data.reason?.kind === 'completed') {
              receipts.set(event, { missing: true })
            }
          }
          state.revision = snapshot.revision
          windows.set(source, state)
        }
      }
      return {
        kind: 'u2chief-message', target: 'chat',
        match(event) {
          if (!/^(assistant\/|tool\/|turn\/|step\/|user\/message|system\/message|llm\/retry|agent\/inbox)/.test(event.type)) return null
          if (!owned.has(event)) sync()
          if (!owned.has(event)) return null
          if (event.type === 'user/message' && event.data.source.kind === 'user') return null
          if (event.type === 'turn/end' && event.data.reason?.kind === 'error') return null
          return { id: String(event.seq), role: 'start', exclusive: true }
        },
        start: () => true,
        update: () => true,
        buildViewNode(context) {
          const start = context.start
          const data = start && receipts.get(start.event)
          if (!data) return null
          return { key: context.key, id: context.id, kind: 'u2chief-message', target: 'chat',
            groupTree: 'turn', location: start.location, anchorSeq: start.event.seq, visibility: 'visible', data }
        },
      }
    }

    const bubbleStyles = `
      .u2chief-group {
        --chief-ink: var(--dsw-alias-label-primary);
        --chief-muted: var(--dsw-alias-label-secondary);
        --chief-accent: var(--dsw-alias-state-business-primary);
        display: grid; gap: 6px; margin-block: 10px 12px; min-width: 0; color: var(--chief-ink);
        container-type: inline-size;
      }
      .u2chief-group[data-continued] { margin-top: 0 }
      .u2chief-line {
        position: relative; display: flex; align-items: center; gap: 9px; min-width: 0;
        width: fit-content; max-width: 100%; padding-left: 42px; box-sizing: border-box;
      }
      .u2chief-avatar {
        position: absolute; top: 5px; left: 0; display: grid; place-items: center;
        width: 31px; height: 31px; border-radius: 50%; color: var(--chief-accent);
        background: color-mix(in srgb, var(--chief-accent) 11%, var(--dsw-alias-bg-base));
      }
      .u2chief-answer {
        box-sizing: border-box; min-width: 0; max-width: 700px; overflow-x: auto; overflow-wrap: anywhere;
        border-radius: 16px; padding: 11px 16px; line-height: 1.65;
        background: color-mix(in srgb, var(--chief-ink) 5%, var(--dsw-alias-bg-base));
      }
      .u2chief-meta {
        display: flex; gap: 3px; align-items: center; flex: none; align-self: flex-end;
        font-size: 12px; font-variant-numeric: tabular-nums; color: var(--chief-muted);
        opacity: 0; padding-bottom: 5px; transition: opacity .14s ease;
      }
      .u2chief-line:is(:hover, :focus-within) .u2chief-meta { opacity: 1 }
      .u2chief-meta button {
        width: 28px; height: 28px; padding: 0; border: 0; background: transparent; color: inherit;
        border-radius: 8px; display: grid; place-items: center; cursor: pointer;
      }
      .u2chief-meta button:hover { color: var(--chief-ink); background: var(--dsw-alias-interactive-bg-hover) }
      .u2chief-meta button:focus-visible { outline: 2px solid var(--chief-accent) }
      .u2chief-meta button[data-copied] { color: var(--chief-accent) }
      @media (hover: none) { .u2chief-meta { opacity: 1 } }
      @media (prefers-reduced-motion: reduce) { .u2chief-meta { transition: none } }
      @container (max-width: 490px) {
        .u2chief-line { padding-left: 35px; gap: 4px; flex-direction: column; align-items: start }
        .u2chief-answer { max-width: 100%; padding: 10px 13px }
        .u2chief-avatar { width: 27px; height: 27px }
        .u2chief-meta { opacity: 1; padding-bottom: 0; align-self: start }
      }
      .u2chief-answer blockquote.u2chief-quote { color: var(--dsw-alias-label-secondary); border-left: 2px solid currentColor;
        padding-left: 10px; margin: 0 0 10px; font-size: .9em; white-space: pre-wrap }
      .u2chief-answer > :first-child { margin-top: 0 }
      .u2chief-answer > :last-child { margin-bottom: 0 }
    `
    function MessageActions({ text, time, t }) {
      const [feedback, setFeedback] = useState('copy')
      useEffect(() => {
        if (feedback === 'copy') return
        const timer = setTimeout(() => setFeedback('copy'), 1700)
        return () => clearTimeout(timer)
      }, [feedback])
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(text)
          setFeedback('copied')
        } catch {
          setFeedback('copyFailed')
        }
      }
      const stamp = Number.isFinite(time) ? new Date(time) : null
      const copied = feedback === 'copied'
      return h('div', { className: 'u2chief-meta' },
        stamp && h('time', { dateTime: stamp.toISOString(), title: stamp.toLocaleString() },
          stamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })),
        h('button', {
          type: 'button', title: t(feedback), 'aria-label': t(feedback), 'data-copied': copied || undefined, onClick: copy,
        }, h('svg', { viewBox: '0 0 20 20', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
          strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true },
        copied ? h('path', { d: 'M4 10l4 4 8-9' }) : feedback === 'copyFailed' ? h('path', { d: 'M5 5l10 10M15 5L5 15' }) :
          h('path', { d: 'M5.5 13H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1.5M9 7h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z' }))))
    }

    function Reply({ node, t }) {
      const { messages, quote, missing, continued, time } = node.data
      if (missing) return h('small', { role: 'status' }, t('undelivered'))
      const labels = {
        code: { copyLabel: t('copy'), copiedLabel: t('copied'),
          toolbarLabels: { codeLabel: t('code'), wrapLabel: t('wrap'), unwrapLabel: t('unwrap') } },
        footnotes: t('footnotes'),
      }
      return h('div', { className: 'u2chief-group', 'data-continued': continued || undefined },
        messages.map((text, index) => h('article', { key: index, className: 'u2chief-line', 'aria-label': id },
          !continued && index === 0 && h('span', { className: 'u2chief-avatar', title: id }, h(Mark)),
          h('div', { className: 'u2chief-answer' },
            index === 0 && quote && h('blockquote', { className: 'u2chief-quote' }, quote),
            h(MarkdownText, { text, labels, omitHtml: true })),
          h(MessageActions, { text, time, t }))))
    }

    function Mark({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true },
        h('path', { d: 'M4 6v5a8 8 0 0 0 16 0V6M12 19v-9', fill: 'none', stroke: 'currentColor', strokeWidth: 2 }),
        ...[[4, 5], [12, 10], [20, 5]].map(([cx, cy]) => h('circle', { key: cx, cx, cy, r: 2.5 })))
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'sessions', 'modelDirectories', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(id, labels))
        const t = ctx.locale.bind(id)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = bubbleStyles
          document.head.append(style)
          return () => style.remove()
        })
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node', key: 'u2chief-message', locale: id,
        }, Reply))
        const opened = { current: null }
        ctx.uiConversation.events.register(chiefEvents(ctx, opened))

        // DSH disables the blank composer without a registered Workspace.
        // Send the first message to the existing Session, then yield to DSH.
        const drafts = new Map()
        function Welcome({ hero, children, useSessions }) {
          const sessionId = useSessions(state => hero && Object.values(state.byId).find(row =>
            row.retainedBy.mainView && row.projectionValues?.agentPreset === id)?.id)
          return sessionId ? h(FirstMessage, { sessionId, key: sessionId }) : children
        }

        function ModelPicker({ directory, disabled, model }) {
          const current = model.pending ?? model.current
          const groups = model.groups ?? []
          const key = (provider, name) => JSON.stringify([provider, name])
          const value = current ? key(current.provider, current.model) : ''
          const choose = async event => {
            const [provider, name] = JSON.parse(event.target.value)
            await directory.select({ provider, model: name })
          }
          const found = groups.some(g => g.id === current?.provider && g.models.some(m => m.id === current.model))
          return h('label', { className: 'u2chief-model' },
            h('select', {
              value, 'aria-label': t('model'), onChange: choose,
              disabled: disabled || model.status === 'selecting' || groups.length === 0,
            },
            !found && h('option', { value, disabled: true }, current?.model ?? t('model')),
            groups.map(group => h('optgroup', { key: group.id, label: group.name ?? group.id },
              group.models.map(m => h('option', { key: m.id, value: key(group.id, m.id) }, m.name || m.id))))),
            h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true },
              h('path', { d: 'm4 6 4 4 4-4', stroke: 'currentColor', strokeWidth: 1.6, fill: 'none' })))
        }

        function FirstMessage({ sessionId }) {
          const directory = ctx.modelDirectories.directoryFor(sessionId)
          const model = useSyncExternalStore(directory.store.subscribe, directory.store.getSnapshot)
          useEffect(() => { directory.load().catch(() => {}) }, [directory])
          const [text, setText] = useState(() => drafts.get(sessionId) ?? '')
          const [state, setState] = useState('ready')
          const submitting = useRef(false)
          const disabled = !text.trim() || state === 'sending' || model.status === 'selecting'
          async function send(event) {
            event.preventDefault()
            if (disabled || submitting.current) return
            submitting.current = true
            setState('sending')
            try {
              const session = ctx.sessions.binding(sessionId)?.session
              const result = await session?.prompt([{ type: 'text', text }], 'queue')
              if (!result?.ok) throw new Error('Prompt rejected')
              drafts.delete(sessionId)
            } catch {
              submitting.current = false
              setState('failed')
            }
          }
          return h('section', { className: 'u2chief-welcome' },
            h('style', null, styles),
            h('div', { className: 'u2chief-brand' }, h(Mark, { size: 25 }), id),
            h('h1', null, t('welcome')),
            h('p', null, t('scope')),
            h('form', { onSubmit: send },
              h('textarea', {
                rows: 3, autoFocus: true, value: text, readOnly: state === 'sending',
                placeholder: t('placeholder'), 'aria-label': t('placeholder'),
                onChange: e => { drafts.set(sessionId, e.target.value); setText(e.target.value) },
                onKeyDown: e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) send(e)
                },
              }),
              h('div', { className: 'u2chief-controls' },
                h(ModelPicker, { directory, model, disabled: state === 'sending' }),
                h('button', { type: 'submit', disabled, title: t('send'), 'aria-label': t('send') },
                  h('svg', { width: 19, height: 19, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
                    h('path', { d: 'M12 20V4m-7 7 7-7 7 7' }))))),
            model.error && h('p', { role: 'alert' }, model.error),
            state === 'failed' && h('p', { role: 'alert' }, t('sendError')))
        }

        function OpenChief({ useSessions }) {
          const ready = useSessions(state => state.phase === 'ready')
          const [attempt, retry] = useState(0)
          const [error, setError] = useState(null)
          useEffect(() => {
            if (!ready) return
            const controller = new AbortController()
            const { signal } = controller
            async function open() {
              try {
                const response = await fetch('api/u2chief.open', { method: 'POST', signal })
                const result = await response.json()
                if (signal.aborted) return
                if (!response.ok || !result.sessionId) return setError(result.error || 'failed')
                opened.current = result.sessionId
                ctx.uiWorkspace.openSession(result.sessionId)
              } catch (error) {
                console.error('u2chief: open',error)
                if (!signal.aborted) setError('failed')
              }
            }
            open()
            return () => controller.abort()
          }, [ready, attempt])

          return h('div', { style: { margin: 'auto', textAlign: 'center', padding: 24, fontSize: 14 } },
            h(Mark, { size: 28 }),
            h('p', { role: error ? 'alert' : 'status' }, t(error ?? 'opening')),
            error && h('button', {
              type: 'button', onClick: () => { setError(null); retry(n => n + 1) },
              style: { color: 'inherit', cursor: 'pointer', border: '1px solid currentColor', borderRadius: 8, padding: '6px 16px' },
            }, t('retry')))
        }

        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, OpenChief))
        ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
          name: 'conversation.hero.frame', id, order: 5,
        }, Welcome))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id, label: id, order: 5,
        }, Mark))
      },
    }
  },
})
