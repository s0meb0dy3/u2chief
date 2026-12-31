import { randomUUID } from 'node:crypto'

export const inject = ['tools']
const retryKind = 'u2chief-retry'
const name = 'send_to_user'

// A delivery belongs to the latest user input in this turn. Only inspect
// committed results, never attempts or partial arguments.
async function deliveryState(session) {
  let delivered = false
  let reminded = false
  for (let end = session.seq; end > 0; end -= 32) {
    const events = await session.readEvents(Math.max(0, end - 32), end)
    for (let i = events.length - 1; i >= 0; i--) {
      const { type, data } = events[i]
      if (type === 'turn/start') return { delivered, reminded, user: false }
      if (type === 'user/message') {
        if (data.source.kind === 'user') return { delivered, reminded, user: true }
        if (data.source.kind === retryKind) reminded = true
      }
      if (type === 'tool/result' && !data.message.isError &&
          data.meta?.u2chief?.callId === data.message.source.callId &&
          data.meta?.u2chief?.messages?.length) delivered = true
    }
  }
  return { delivered, reminded, user: false }
}

const text = { type: 'string' }
const texts = { type: 'array', items: text }

export const sendToUser = {
  name,
  description: '唯一对用户可见的回复通道。content 是 Markdown 字符串或数组，每一项独立成泡。最终回复请设 end_turn=true。',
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
      if (state.user && !state.delivered) throw new Error('请先通过 send_to_user 回复用户，再结束本轮。')
    }
    exec.signal.throwIfAborted()
    if (end_turn) exec.concludeTurn()
    return { messages, quote: quote_question === true, callId: exec.callId }
  },
}

export function apply(ctx) {
  ctx.tools.register(sendToUser)
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const state = await deliveryState(agent.session)
    if (!state.user || state.delivered || state.reminded || signal.aborted) return
    agent.steer({
      id: randomUUID(), role: 'user', source: { kind: retryKind },
      content: [{ type: 'text', text: '刚才的普通文本对用户不可见。请立即调用 send_to_user，传入非空 content 和 end_turn=true，完成本次回复。' }],
    })
  })
}
