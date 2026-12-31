import { randomUUID } from 'node:crypto'
import { reportKind } from './review.js'

export const inject = ['tools']
const retryKind = 'u2chief-retry'
const name = 'send_to_user'

// A delivery belongs to the latest user input in this turn. Only inspect
// committed results, never attempts or partial arguments.
async function deliveryState(session) {
  let reminded = false
  let reassigned
  let mixed
  for (let end = session.seq; end > 0; end -= 32) {
    const events = await session.readEvents(Math.max(0, end - 32), end)
    for (let i = events.length - 1; i >= 0; i--) {
      const { type, data } = events[i]
      if (type === 'turn/start') return { pending: false }
      if (type === 'user/message') {
        if (data.source.kind === 'user') return { reminded, pending: true, mixed }
        if (data.source.kind === reportKind) {
          return { reminded, report: true, pending: reassigned !== data.source.session_id }
        }
        if (data.source.kind === retryKind) reminded = true
      }
      // The assistant message precedes execution of its whole batch. Look only
      // at that step, so the model can recover with a standalone call.
      if (type === 'assistant/message' && mixed === undefined) {
        mixed = data.message.content.filter(block => block.type === 'tool-call').length > 1
      }
      if (type === 'tool/result' && data.message.isError === false && data.message.source.kind === 'tool' &&
          data.meta?.u2chief?.callId === data.message.source.callId &&
          data.meta?.u2chief?.messages?.length) return { pending: false }
      if (type === 'tool/result' && !data.message.isError && data.meta?.u2chiefTask?.state === 'running') {
        reassigned = data.meta.u2chiefTask.session_id
      }
    }
  }
  return { pending: false }
}

// Check before permission prompts and side effects. Worker reports, jobs and
// other system inputs have no mandatory acknowledgement.
async function firstReply(exec, next) {
  if (exec.agent?.session.header?.agentPreset !== 'u2chief') return next()
  const state = await deliveryState(exec.agent.session)
  if (!state.pending || state.report) return next()
  if (exec.name !== name || state.mixed) {
    return { kind: 'deny', reason: '本步尚未执行。先单独调用 send_to_user 简短回应用户，继续工作用 end_turn=false。下一步再调用其他工具。' }
  }
  const { content, end_turn } = exec.arguments ?? {}
  if (!end_turn && content) {
    const opening = (Array.isArray(content) ? content : [content]).join('\n')
    const visible = opening.replace(/\[([^\]\n]+)\]\([^\s)]+\)/gu, '$1').trim()
    if (Array.from(visible).length > 140) {
      return { kind: 'deny', reason: '首条确认尚未发送。请缩短到 140 字以内，只说下一步。直接给出完整答复时可用 end_turn=true。' }
    }
  }
  return next()
}

const text = { type: 'string' }
const texts = { type: 'array', items: text }

export const sendToUser = {
  name,
  description: '用户发言后第一步单独调用。还要查证或执行时，先用一句话回应，end_turn=false。可直接回答时一次答完，end_turn=true。content 每一项独立成泡。',
  parameters: {
    type: 'object',
    properties: {
      content: { oneOf: [text, texts] },
      quote_question: { type: 'boolean', description: '需要引用本轮用户问题时开启。' },
      end_turn: { type: 'boolean', description: '发送后结束本轮。省略时可继续协调。' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { messages: texts, quote: { type: 'boolean' }, callId: text },
      required: ['messages', 'quote', 'callId'], additionalProperties: false,
    },
    render: (_, value) => [{ type: 'text', text: JSON.stringify({ delivered: value.messages.length > 0 }) }],
    // DSH journals this with the result but does not feed it back to the model.
    presentationMeta: (_, value) => ({ u2chief: value }),
  },
  async execute({ content, quote_question, end_turn }, exec) {
    exec.signal.throwIfAborted()
    const messages = content === undefined ? [] : Array.isArray(content) ? content : [content]
    if (messages.some(item => typeof item !== 'string' || !item.trim()) ||
        (!messages.length && (content !== undefined || !end_turn))) {
      throw new Error('content 必须包含至少一条非空 Markdown 消息。')
    }
    if (!messages.length) {
      const state = await deliveryState(exec.agent.session)
      if (state.pending) throw new Error('请先通过 send_to_user 回复用户，再结束本轮。')
    }
    exec.signal.throwIfAborted()
    if (end_turn) exec.concludeTurn()
    return { messages, quote: quote_question === true, callId: exec.callId }
  },
}

export function apply(ctx) {
  ctx.tools.register(sendToUser)
  ctx.on('tools/pre-execute', firstReply)
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const state = await deliveryState(agent.session)
    if (!state.pending || state.reminded || signal.aborted) return
    agent.steer({
      id: randomUUID(), role: 'user', source: { kind: retryKind },
      content: [{ type: 'text', text: state.report
        ? '内部报告尚未交付。待验收任务先记录结论或返工。核验不了请记录 needs_decision。除已返工外，请用 send_to_user 报告结果或缺口。'
        : '普通文字对用户不可见。请单独调用 send_to_user。还需执行时先简短回应并设 end_turn=false，直接答完设 end_turn=true。' }],
    })
  })
}
