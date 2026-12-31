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
  let definition, reply, dock, snapshot, revision = 0
  const source = { getSnapshot: () => snapshot }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { main: { id: 'main', projectionValues: { agentPreset: 'u2chief' } } } }) },
    binding: () => ({ eventSource: source }),
  }
  const ctx = {
    sessions, effect() {}, locale: { bind: () => key => key },
    slots: {
      inject: (_, register) => register(),
      register: (props, component) => {
        if (props.key === 'u2chief-message') reply = component
        if (props.id === 'u2chief-activity') dock = component
      },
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
    activity({ preset = 'u2chief', running = true, waiting = false } = {}) {
      const slot = dock({ session: { sessionId: 'main', running }, useProjection: () => preset,
        useSessionStatus: read => read(new Map([['main', { pendingInteraction: waiting }]])) })
      return slot?.props.events?.activity(source)
    },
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

test('任务报告不生成聊天气泡，结案后提醒发言，成功返工允许静默结束', async () => {
  const ui = client()
  const report = { seq: 1, type: 'user/message', data: { source: { kind: 'u2chief-task-report', session_id: 'w' },
    content: [{ type: 'text', text: '内部报告与工具细节' }] } }
  ui.set([report, call, result])
  assert.equal(ui.view(report), null)
  assert.ok(!ui.view(result).data.quote)
  let stop
  apply({ tools: { register() {} }, on: (_, fn) => { stop = fn } })
  for (const state of ['completed', 'running']) {
    const events = [report, { ...result, data: { ...result.data, meta: { u2chiefTask: { session_id: 'w', state } } } }]
    await stop(execution(events))
    assert.equal(events.length, state === 'completed' ? 3 : 2)
  }
})

function firstStep(events, preset = 'u2chief') {
  let before
  apply({ tools: { register() {} }, on(type, handler) { if (type === 'tools/pre-execute') before = handler } })
  const exec = execution(events)
  exec.agent.session.header = { agentPreset: preset }
  return async (name, args = {}) => before({ ...exec, name, arguments: args }, () => ({ kind: 'allow' }))
}

test('首句前拒绝执行，混合批次不放行，单独送达后才继续', async () => {
  const events = [user]
  const before = firstStep(events)
  assert.equal((await before('project_list')).kind, 'deny')
  const batch = names => ({ type: 'assistant/message', data: {
    message: { content: names.map(name => ({ type: 'tool-call', name })) },
  } })
  events.push(batch(['send_to_user', 'assignment_create']))
  assert.equal((await before('send_to_user', { content: '我来安排。' })).kind, 'deny')
  assert.equal((await before('assignment_create')).kind, 'deny')
  events.push(batch(['send_to_user']))
  assert.equal((await before('send_to_user', { content: '我来安排。' })).kind, 'allow')
  events.push({ ...result, data: { ...result.data, message: { ...result.data.message, isError: true } } })
  assert.equal((await before('read')).kind, 'deny')
  events.push(call, result)
  assert.equal((await before('read')).kind, 'allow')
  events.push(user)
  assert.equal((await before('bash')).kind, 'deny')
})

test('首条确认最多 140 字，链接目标不计入，直接回答和详细交付允许长文', async () => {
  const events = [user]
  const send = (content, end_turn = false) => firstStep(events)('send_to_user', { content, end_turn })
  const long = '好'.repeat(141)
  assert.equal((await send('💡'.repeat(140))).kind, 'allow')
  assert.equal((await send(long)).kind, 'deny')
  assert.equal((await send(['好'.repeat(80), '好'.repeat(80)])).kind, 'deny')
  assert.equal((await send('[任务](https://example.com/' + long + ')')).kind, 'allow')
  assert.equal((await send(long, true)).kind, 'allow')
  events.push(call, result)
  assert.equal((await send(long)).kind, 'allow')
})

test('原生 Worker、后台回报、独立系统轮次均不强制发首句', async () => {
  assert.equal((await firstStep([user], 'standard')('read')).kind, 'allow')
  for (const kind of ['u2chief-task-report', 'tool-jobs']) {
    const events = [user, { type: 'turn/start' }, { type: 'user/message', data: { source: { kind, session_id: 'w' } } }]
    assert.equal((await firstStep(events)('read')).kind, 'allow')
  }
  const events = Array.from({ length: 37 }, () => user)
  events.push({ type: 'turn/start' }, ...Array.from({ length: 20 }, () => ({ type: 'step/start' })))
  assert.equal((await firstStep(events)('read')).kind, 'allow')
})

test('活动只显示在运行中的 Chief，描述优先，隐藏草稿、部分参数和内部标识', () => {
  const ui = client()
  const events = [{ type: 'turn/start' }, user]
  const add = (type, data) => {
    const event = { type, data, seq: events.length }
    events.push(event)
    ui.set(events, 'append', [event])
  }
  ui.set(events)
  assert.equal(ui.activity().kind, 'thinking')
  for (const state of [{ preset: 'standard' }, { running: false }, { waiting: true }]) assert.equal(ui.activity(state), undefined)
  add('assistant/live-chunk', { chunk: { type: 'text-delta', text: '内部草稿' } })
  assert.equal(ui.activity().kind, 'thinking')
  add('assistant/live-chunk', { chunk: { type: 'tool-call-delta', name: 'assignment_create', argumentsDelta: '隐藏参数' } })
  assert.equal(ui.activity().kind, 'dispatch')
  add('tool/call', { name: 'assignment_create', arguments: JSON.stringify({ title: '只读检查', description: '核对  项目\n配置' }) })
  assert.equal(ui.activity().detail, '核对 项目 配置')
  assert.equal(ui.view(events.at(-1)), null)
  add('tool/call', { name: 'working_state', arguments: '{"action":"assignments"}' })
  assert.equal(ui.activity().kind, 'progress')
  add('tool/call', { name: 'assignment_send', arguments: '{"session_id":"private","reason":"rework"}' })
  assert.equal(ui.activity().kind, 'rework')
  add('tool/call', { name: 'assignment_summary', arguments: '{"description":"' + '💡'.repeat(75) + '"}' })
  assert.equal(Array.from(ui.activity().detail).length, 60)
  add('tool/call', { name: 'bash', arguments: '{"command":"never print me"}' })
  assert.equal(ui.activity().kind, 'command')
  assert.ok(!JSON.stringify(ui.activity()).includes('never print me'))
  add('turn/end', { reason: { kind: 'completed' } })
  assert.equal(ui.activity(), undefined)
  ui.set(events)
  assert.equal(ui.activity(), undefined)
})

test('验收及文件检查状态按当前模型步骤聚合，不暴露路径', () => {
  const ui = client()
  const events = [{ type: 'user/message', data: { source: { kind: 'u2chief-task-report', state: 'review' } } }]
  ui.set(events)
  assert.equal(ui.activity().kind, 'review')
  const read = file_path => {
    events.push({ type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path }) } })
    ui.set(events)
    return ui.activity()
  }
  assert.equal(read('/secret/a.js').value, 'a.js')
  assert.equal(read('/secret/a.js').value, 'a.js')
  assert.equal(read('/other/b.js').value, '2')
  events.push({ type: 'step/start' })
  assert.equal(read('C:\\project\\readme.md').value, 'readme.md')
})
