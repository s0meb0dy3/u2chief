import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { apply, sendToUser } from '../delivery.js'

const user = { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '要点？' }] } }
const call = { seq: 2, type: 'tool/call', data: { turn: 1, step: 1, name: 'send_to_user', callId: 'a' } }
const result = {
  seq: 3, type: 'tool/result', sourceEventSeqs: [2],
  data: {
    turn: 1, step: 1,
    message: { source: { kind: 'tool', callId: 'a' }, isError: false },
    meta: { u2chief: { callId: 'a', messages: ['第一条', '第二条'], quote: true } },
  },
}

function execution(events) {
  const session = {
    get seq() { return events.length },
    readEvents: async (start, end) => events.slice(start, end),
  }
  const agent = { session, steer: data => events.push({ type: 'user/message', data }) }
  return { agent, signal: new AbortController().signal, callId: 'a', concludeTurn() { this.concluded = true } }
}

test('单条与多条消息可连续发送，最后一次调用才结束', async () => {
  const exec = execution([user])
  const first = await sendToUser.execute({ content: '一条\n\n两段' }, exec)
  assert.deepEqual(first.messages, ['一条\n\n两段'])
  assert.equal(exec.concluded, undefined)
  const second = await sendToUser.execute({ content: ['第一条', '第二条'], quote_question: true, end_turn: true }, exec)
  assert.deepEqual(sendToUser.output.presentationMeta({}, second), result.data.meta)
  assert.equal(exec.concluded, true)
})

test('拒绝空消息、未回复用户就静默结束、以及取消后的调用', async () => {
  const exec = execution([user])
  for (const content of [undefined, '  ', [], ['有效', ''], [1]]) {
    await assert.rejects(sendToUser.execute({ content, end_turn: true }, exec))
  }
  assert.equal(exec.concluded, undefined)
  exec.signal = AbortSignal.abort()
  await assert.rejects(sendToUser.execute({ content: '取消' }, exec), { name: 'AbortError' })
  const silent = execution([user, call, result])
  assert.deepEqual((await sendToUser.execute({ end_turn: true }, silent)).messages, [])
  assert.equal(silent.concluded, true)
})

test('每条新输入最多提醒一次，已送达和已取消的轮次不提醒', async () => {
  let stop
  apply({ tools: { register() {} }, on: (name, handler) => { if (name === 'agent/turn-stopping') stop = handler } })
  const events = [user, call, result]
  const exec = execution(events)
  await stop(exec)
  assert.equal(events.length, 3)
  events.push(user)
  await stop(exec)
  await stop(exec)
  assert.equal(events.length, 5)
  assert.equal(events.at(-1).data.source.kind, 'u2chief-retry')
  events.push(user)
  await stop({ ...exec, signal: AbortSignal.abort() })
  assert.equal(events.length, 6)
})

// Exercise the shipped DSH Client registration with a synthetic event window.
function client() {
  let definition, reply, snapshot, revision = 0
  const source = { getSnapshot: () => snapshot }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { main: { id: 'main', projectionValues: { agentPreset: 'u2chief' } } } }) },
    binding: () => ({ eventSource: source }),
  }
  const ctx = {
    sessions, effect() {}, locale: { bind: () => key => key },
    slots: {
      inject: (_, register) => register(),
      register: (props, component) => { if (props.key === 'u2chief-message') reply = component },
    },
    uiConversation: { events: { register: value => { definition = value } } },
  }
  const react = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const loader = { load: module => module.factory(key => key === 'react' ? react : {}).apply(ctx) }
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: loader } })
  return {
    set(events, kind = 'replace', changed = events) {
      const wrap = event => ({ event })
      snapshot = { revision: ++revision, entries: events.map(wrap), change: { kind, entries: changed.map(wrap) } }
    },
    match(event) { return definition.match(event) },
    view(event) {
      const match = definition.match(event)
      assert.ok(match.exclusive)
      return definition.buildViewNode({ start: { event }, id: match.id, key: match.id })
    },
    render(node) { return reply({ node, t: key => key }) },
  }
}

test('实时和重放各显示两个独立的气泡，引用一次，保留原生用户消息', () => {
  const ui = client()
  ui.set([user, call])
  assert.equal(ui.match(user), null)
  assert.equal(ui.view(call), null)
  ui.set([user, call, result], 'append', [result])
  const visible = ui.view(result)
  assert.equal(visible.groupTree, 'turn')
  const bubbles = ui.render(visible).children[0]
  assert.equal(bubbles.length, 2)
  assert.deepEqual(Array.from(bubbles, b => b.children[1].children[1].props.text), ['第一条', '第二条'])
  assert.deepEqual(Array.from(bubbles, b => b.children[2].props.text), ['第一条', '第二条'])
  assert.equal(bubbles[0].children[1].children[0].children[0], '要点？')
  assert.equal(bubbles[1].children[1].children[0], false)
  assert.equal(bubbles[0].children[0].props.className, 'u2chief-avatar')
  assert.equal(bubbles[1].children[0], false)
  const replay = structuredClone([user, call, result])
  ui.set(replay)
  assert.deepEqual(ui.view(replay[2]), visible)
})

test('只处理 Chief 事件。流式草稿、普通回复、错误、重复及错配回执均不可见', () => {
  const ui = client()
  const hidden = [
    { seq: 4, type: 'assistant/live-chunk', data: { text: '内部' } },
    { seq: 5, type: 'assistant/message', data: { text: '普通' } },
    { ...result, seq: 6 },
  ]
  ui.set([user, call, result, ...hidden])
  for (const event of hidden) assert.equal(ui.view(event), null)
  assert.equal(ui.match(structuredClone(hidden[1])), null)
  for (const change of [{ message: { isError: true } }, { step: 2 }, { turn: 2 }, { meta: {} }]) {
    const wrong = { ...result, data: { ...result.data, ...change } }
    ui.set([user, call, wrong])
    assert.equal(ui.view(wrong), null)
  }
})

test('补发仍未送达时只显示状态', () => {
  const ui = client()
  const reminder = { seq: 2, type: 'user/message', data: { source: { kind: 'u2chief-retry' } } }
  const end = { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } }
  ui.set([user, reminder, end])
  assert.equal(ui.view(reminder), null)
  assert.equal(ui.render(ui.view(end)).props.role, 'status')
})

test('连续两次发送只展示一次头像，新一条用户消息开始下一组', () => {
  const ui = client()
  const log = [user]
  const avatars = []
  for (const seq of [2, 4, 7]) {
    const offset = log.length
    if (seq === 7) log.push({ ...user, seq: 6 })
    const outgoing = { ...call, seq }
    const accepted = { ...result, time: 1234567, seq: seq + 1, sourceEventSeqs: [seq] }
    log.push(outgoing, accepted)
    ui.set(log, 'append', log.slice(offset))
    const [first] = ui.render(ui.view(accepted)).children[0]
    avatars.push(Boolean(first.children[0]))
    assert.equal(first.children[2].props.time, 1234567)
  }
  assert.deepEqual(avatars, [true, false, true])
})

test('文件工具的回报不会被当成发言，原生审批仍交给 DSH 处理', () => {
  const ui = client()
  const read = { ...call, data: { ...call.data, name: 'read' } }
  const approval = { type: 'approval/request', seq: 4, data: {} }
  ui.set([user, read, result, approval])
  assert.equal(ui.view(read), null)
  assert.equal(ui.view(result), null)
  assert.equal(ui.match(approval), null)
})
