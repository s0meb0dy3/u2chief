import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, listProjects } from '../coordination.js'

const signal = new AbortController().signal
const registry = {
  list: () => [
    { id: '1', title: '星桥', defaultEnvironmentId: 'web' },
    { id: '2', title: '星桥', defaultEnvironmentId: 'api' },
  ],
  environments: {
    get(id) {
      const paths = id === 'web' ? ['/web', '/web-docs'] : ['/api']
      return { resources: paths.map(path => ({ kind: 'dir', path })) }
    },
    unavailable: async resources => resources.filter(r => r.path === '/web-docs'),
  },
}

function setup(log = []) {
  const tools = new Map()
  apply({ tools: { register: tool => tools.set(tool.name, tool) }, workspaceRegistry: registry })
  const session = {
    header: { agentPreset: 'u2chief' },
    get seq() { return log.length },
    readEvents: async (start, end) => log.slice(start, end),
  }
  const add = (type, data, extra = {}) => {
    const seq = log.length
    log.push({ seq, type, time: seq, data, ...extra })
    return seq
  }
  const call = (name, args) => tools.get(name).execute(args, { agent: { session }, signal })
  function commit(name, value, { args = {}, failed = false, wrong = false } = {}) {
    const data = { turn: 1, step: 2, callId: 'call-' + log.length }
    const seq = add('tool/call', { ...data, arguments: JSON.stringify(args), name })
    const meta = name === 'working_state'
      ? tools.get(name).output.presentationMeta(args, value)
      : { u2chief: { callId: data.callId, messages: value } }
    add('tool/result', {
      ...data, step: wrong ? 3 : data.step, meta,
      message: { source: { kind: 'tool', callId: data.callId }, content: [{ type: 'text', text: JSON.stringify(value) }], isError: failed },
    }, { sourceEventSeqs: [seq] })
  }
  return { log, call, commit, add, session }
}

test('项目目录实时读取，保留重名项目、多目录和失效路径，不修改工作区', async () => {
  const first = await listProjects(registry, { query: '星桥', limit: 1 }, signal)
  assert.equal(first.total, 2)
  assert.equal(first.projects[0].project_id, '1')
  assert.deepEqual(first.projects[0].directories[1], { path: '/web-docs', available: false })
  const next = await listProjects(registry, { query: '星桥', offset: first.next_offset }, signal)
  assert.equal(next.projects[0].workspace_dir, '/api')
  assert.equal(next.next_offset, null)
  assert.equal((await listProjects(registry, { query: 'API' }, signal)).total, 1)
  await assert.rejects(listProjects(registry, { limit: 0 }, signal))
  await assert.rejects(listProjects(registry, {}, AbortSignal.abort()), { name: 'AbortError' })
})

test('只检索用户、问卷和已送达气泡，跳过错误与内部过程，保留顺序和上下文', async () => {
  const { add, call, commit, log } = setup()
  add('turn/start', { turn: 1 })
  add('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '评审准备' }] })
  add('assistant/message', { text: '内部草稿' })
  add('user/message', { source: { kind: 'u2chief-retry' }, content: [{ type: 'text', text: '内部提醒' }] })
  commit('read', ['内部文件'])
  commit('send_to_user', ['内部失败'], { failed: true })
  commit('send_to_user', ['内部错配'], { wrong: true })
  commit('send_to_user', ['先对齐评审目标', '下一步准备清单'])
  commit('ask_user_question', { answers: [{ id: 'date', selected: ['周五'] }] },
    { args: { questions: [{ id: 'date', question: '评审日期' }] } })
  const results = await Promise.all([call('conversation_search', { query: '评审' }), call('conversation_search', { query: '内部' })])
  assert.equal(results[0].total, 3)
  assert.equal(results[1].total, 0)
  assert.equal(results[0].matches[0].text, '评审日期\n周五')
  const hit = await call('conversation_search', { query: '目标 评审', role: 'assistant' })
  const restored = setup(log)
  const read = await restored.call('conversation_read', { message_id: hit.matches[0].message_id })
  assert.equal(read.before[0].text, '评审准备')
  assert.equal(read.after[0].text, '下一步准备清单')
  await assert.rejects(call('conversation_read', { message_id: 'absent' }))
  await assert.rejects(call('conversation_search', { query: '  ' }))
})

test('长消息分页读取，窗口跨批次也只记一次，不跨会话检索', async () => {
  const { add, call, commit, session } = setup()
  for (let i = 0; i < 255; i++) add('step/start', {})
  commit('send_to_user', ['a'.repeat(6200) + '末尾'])
  const hit = (await call('conversation_search', { query: '末尾' })).matches[0]
  const head = await call('conversation_read', { message_id: hit.message_id })
  const tail = await call('conversation_read', { message_id: hit.message_id, offset: head.next_offset })
  assert.equal(head.message.text + tail.message.text, 'a'.repeat(6200) + '末尾')
  assert.equal((await setup().call('conversation_search', { query: '末尾' })).total, 0)
  session.header.agentPreset = 'standard'
  await assert.rejects(call('conversation_search', { query: '末尾' }), /主会话/)
})

test('约定只在 DSH 记录成功回执后生效，重启可查、可修改和关闭', async () => {
  const { log, call, commit } = setup()
  const tool = 'working_state'
  const original = await call(tool, { action: 'add', kind: 'decision', text: '周五评审' })
  commit(tool, original, { failed: true })
  assert.equal((await call(tool, { action: 'list' })).total, 0)
  commit(tool, original)
  const id = original.entry.id
  const updated = await call(tool, { action: 'update', id, text: '周四评审' })
  commit(tool, updated)
  const restart = setup(log)
  assert.deepEqual((await restart.call(tool, { action: 'list', kind: 'decision' })).entries, [updated.entry])
  assert.equal((await restart.call('conversation_search', { query: '周四' })).total, 0)
  restart.commit(tool, await restart.call(tool, { action: 'close', id }))
  assert.equal((await setup(log).call(tool, { action: 'list' })).total, 0)
  await assert.rejects(call(tool, { action: 'update', id, text: '已关闭' }))
  await assert.rejects(call(tool, { action: 'add', kind: 'decision', text: '  ' }))
})
