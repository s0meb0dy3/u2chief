import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAssignments } from '../assignments.js'
import { apply } from '../assignment-tools.js'
import { reportKind, lastRound } from '../review.js'

const plan = { title: '交付清单', project: '/sample', user_words: '写 A 和 B', content: '完成清单', done_when: ['含 A', '含 B'] }

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'u2chief-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const agents = new Map(), tools = new Map(), warnings = [], jobs = []
  const workspace = { id: 'sample', sessionIds: [], defaultEnvironmentId: 'env' }
  const journal = join(root, 'assignments.json')
  let observer, jobEvent, dispose, guard, service, callId = 0, binding = 'chief'

  function newAgent(id, cwd, preset = 'standard') {
    const events = [], nextTurn = []
    const session = {
      id, header: { cwd, agentPreset: preset },
      get seq() { return events.length },
      readEvents: async (a, b) => Object.freeze(events.slice(a, b)),
    }
    const agent = {
      id, session, events, status: 'idle', wakes: 0, turn: 0,
      model: { current: () => ({ provider: 'test', model: 'mini' }), select(m) { this.selected = m } },
      inbox: { nextTurn, remove(id) { const i = nextTurn.findIndex(m => m.id === id); if (i !== -1) nextTurn.splice(i, 1) } },
      emit(type, data, sourceEventSeqs) {
        const e = { type, data, sourceEventSeqs, seq: session.seq }
        events.push(e)
        observer(session, e)
        return e.seq
      },
      followup(msg) {
        nextTurn.push(msg)
        this.emit('agent/inbox/spliced', { inserted: [msg] })
      },
      start(input = nextTurn.shift()) {
        this.status = 'running'
        this.emit('turn/start', { turn: ++this.turn })
        this.emit('step/start', { turn: this.turn, step: 1 })
        if (input) this.emit('user/message', input)
        return input
      },
      end(text = '交付完成', reason = { kind: 'completed' }) {
        this.emit('assistant/message', { turn: this.turn, message: { content: [{ type: 'text', text }] } })
        this.status = 'idle'
        this.emit('turn/end', { turn: this.turn, reason })
      },
      wake() { this.wakes++ },
      whenIdle: async () => {},
      cancel() { nextTurn.length = 0; if (this.status === 'running') this.end('', { kind: 'aborted' }) },
    }
    agents.set(id, agent)
    return agent
  }
  const chief = newAgent('chief', join(root, 'workspace'), 'u2chief')
  const ctx = {
    agents,
    tools: { register: tool => tools.set(tool.name, tool), guard: fn => { guard = fn } },
    sessions: { flush: async () => true },
    jobs: {
      list: () => jobs,
      kill(id) { jobs.find(j => j.id === id).status = 'killed' },
      events: { subscribe: (_, handler) => { jobEvent = handler } },
    },
    workingDirectory: { get: s => s.header.cwd },
    agentPresets: { presetForSession: s => s.header.agentPreset },
    workspaceRegistry: {
      get: id => id === workspace.id ? workspace : undefined,
      list: () => [workspace], archivedSessionIds: [],
      environments: { mainDirectory: () => '/sample', unavailable: async () => [], get: () => ({ resources: [{ path: '/sample' }] }) },
    },
    sessionController: {
      async create(request) {
        assert.deepEqual(request, { workspaceId: workspace.id })
        const sessionId = 'worker-' + workspace.sessionIds.length
        workspace.sessionIds.push(sessionId)
        newAgent(sessionId, '/sample')
        return { sessionId }
      },
      async rename({ sessionId, title }) { agents.get(sessionId).title = title },
      async resolveAgent(id) { return { agent: agents.get(id) } },
    },
    effect: fn => { dispose = fn() },
    on: (name, fn) => { if (name === 'session/event') observer = fn },
    logger: { warn: (_, e) => warnings.push(e) },
  }
  const exec = { agent: chief, signal: new AbortController().signal, concludeTurn() { this.concluded = true } }
  const call = (name, args, options = {}) => tools.get('assignment_' + name).execute(args, { ...exec, callId: ++callId, ...options })
  const status = async () => (await service.execute('assignments', {}, exec)).tasks
  const sync = async () => { await Promise.resolve(); return status() }
  async function restart() {
    dispose?.()
    service = createAssignments(ctx, { root, boundId: async () => binding })
    ctx.u2chiefAssignments = service
    service.start()
    apply(ctx)
    await sync()
    await sync()
  }
  await restart()
  t.after(() => dispose())
  async function create() {
    const result = await call('create', plan)
    return agents.get(result.session_id)
  }
  const check = (name, step = 1, isError = false) => {
    const turn = chief.turn, id = String(++callId)
    chief.emit('step/start', { step, turn })
    const denial = guard({ agent: chief, name })
    if (denial) return denial
    const seq = chief.emit('tool/call', { step, turn, name, callId: id })
    chief.emit('tool/result', { step, turn, message: { isError, source: { callId: id } } }, [seq])
  }
  return { ctx, chief, workspace, agents, tools, create, call, sync, restart, check, warnings, jobs,
    settled: job => jobEvent({ type: 'settled', job }), journal, rebind: id => { binding = id } }
}

test('独立 Worker 归入已登记项目，继承模型，重放同一调用不重复创建', async t => {
  const { call, tools, workspace, agents, sync } = await setup(t)
  assert.equal(tools.size, 5)
  const requests = [1, 2].map(() => call('create', plan, { callId: 'same' }))
  const [a, b] = await Promise.all(requests)
  assert.deepEqual(a, b)
  assert.deepEqual(workspace.sessionIds, [a.session_id])
  const worker = agents.get(a.session_id)
  assert.equal(worker.title, plan.title)
  assert.equal(worker.model.selected.model, 'mini')
  const input = worker.start()
  assert.match(input.content[0].text, /写 A 和 B/)
  assert.equal(input.source.kind, 'u2chief-assignment')
  assert.equal((await sync())[0].state, 'running')
})

test('拒绝未登记目录、不可用项目、空标准、已中止和越权操作', async t => {
  const { ctx, call, workspace, agents, create, rebind } = await setup(t)
  await assert.rejects(call('create', { ...plan, project: '/other' }), /project_list/)
  await assert.rejects(call('create', { ...plan, done_when: [] }), /done_when/)
  await assert.rejects(call('create', plan, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  const env = ctx.workspaceRegistry.environments
  env.unavailable = async r => r
  await assert.rejects(call('create', plan), /目录不可用/)
  assert.equal(workspace.sessionIds.length, 0)
  env.unavailable = async () => []
  const worker = await create()
  await assert.rejects(call('cancel', { session_id: 'chief' }), /找不到/)
  await assert.rejects(call('create', plan, { agent: worker }), /绑定/)
  env.mainDirectory = () => '/other'
  await assert.rejects(call('send', { session_id: worker.id, reason: 'decision', content: '继续' }), /已改变/)
  rebind('other')
  await assert.rejects(call('cancel', { session_id: worker.id }), /绑定/)
  assert.equal(agents.size, 2)
})

test('报告只搬运最后的文字，等待 Chief 空闲，在同一会话验收并显式结案', async t => {
  const { chief, create, sync, call, check, restart, warnings } = await setup(t)
  const worker = await create()
  chief.start()
  worker.start()
  worker.emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '内部草稿' }] } })
  worker.end('清单已交付')
  assert.equal((await sync())[0].state, 'review')
  assert.equal(chief.status, 'running')
  assert.equal(chief.inbox.nextTurn.length, 1)
  chief.end()
  const notice = chief.start()
  assert.equal(notice.source.kind, reportKind)
  assert.match(notice.content[0].text, /清单已交付/)
  assert.doesNotMatch(notice.content[0].text, /内部草稿/)
  const summary = { session_id: worker.id, summary: '符合要求', evidence: '在清单中看到了 A 和 B' }
  assert.match(check('send_to_user'), /先核验/)
  assert.match(check('write'), /权限/)
  await assert.rejects(call('summary', summary), /检查记录/)
  check('read', 1, true)
  await assert.rejects(call('summary', summary), /检查记录/)
  check('read', 2)
  await assert.rejects(call('summary', { ...summary, evidence: ' ' }), /evidence/)
  assert.equal((await call('summary', summary)).state, 'completed')
  assert.equal(check('send_to_user'), undefined)
  chief.end()
  await sync()
  await restart()
  assert.equal((await sync())[0].state, 'completed')
  assert.equal(chief.inbox.nextTurn.length, 0)
  assert.deepEqual(warnings, [])
})

test('并行检查按步计数，禁止第四轮和其他任务借报告执行', async t => {
  const { chief, create, sync, call, check } = await setup(t)
  const a = await create(), b = await create()
  a.start()
  a.end()
  await sync()
  chief.start()
  for (let step = 1; step <= 3; step++) {
    assert.equal(check('read', step), undefined)
    assert.equal(check('grep', step), undefined)
  }
  assert.match(check('bash', 4), /三轮/)
  await assert.rejects(call('create', plan), /报告/)
  await assert.rejects(call('send', { session_id: b.id, content: '返工', reason: 'rework' }), /当前有效/)
  await assert.rejects(call('send', { session_id: a.id, content: '跳过', reason: 'decision' }), /自动验收/)
  chief.end()
  assert.equal((await sync()).find(task => task.session_id === a.id).state, 'waiting')
})

test('返工仅续发原会话，最多两次，仍有差距时等待决定', async t => {
  const { chief, create, sync, call, workspace } = await setup(t)
  const worker = await create()
  const session_id = worker.id
  const send = () => call('send', { session_id, reason: 'rework', content: '缺 B' })
  for (let n = 0; n < 3; n++) {
    worker.start()
    worker.end('只有 A')
    await sync()
    const report = chief.start()
    assert.equal(report.source.worker_turn, n + 1)
    if (n < 2) {
      assert.equal((await send()).reworks, n + 1)
      assert.match(worker.inbox.nextTurn[0].content[0].text, /缺 B/)
    } else {
      await assert.rejects(send(), /两次/)
      const result = await call('summary', { session_id, outcome: 'needs_decision', summary: '仍缺 B' })
      assert.equal(result.state, 'waiting')
    }
    chief.end()
  }
  assert.equal(workspace.sessionIds.length, 1)
  assert.equal((await sync())[0].reworks_left, 0)
  assert.equal(worker.inbox.nextTurn.length, 0)
  assert.equal((await call('send', { session_id, reason: 'decision', content: '用户确认继续补 B' })).state, 'running')
})

test('暂停可恢复，取消永久生效，过期完成信号不能再次唤醒', async t => {
  const { chief, create, sync, call, jobs, restart } = await setup(t)
  const worker = await create()
  const session_id = worker.id
  worker.start()
  jobs.push({ owner: 'other', id: 'a', status: 'running' }, { owner: session_id, id: 'b', status: 'running' })
  assert.equal((await call('stop', { session_id })).state, 'stopped')
  assert.deepEqual(jobs.map(j => j.status), ['running', 'killed'])
  worker.start({ source: { kind: 'tool-jobs' } })
  worker.end('作业被终止')
  assert.equal((await sync())[0].state, 'stopped')
  assert.equal(chief.inbox.nextTurn.length, 0)
  await call('send', { session_id, reason: 'decision', content: '继续' })
  worker.start()
  worker.end()
  await sync()
  assert.equal(chief.inbox.nextTurn.length, 1)
  await call('cancel', { session_id })
  assert.equal(chief.inbox.nextTurn.length, 0)
  worker.end('迟到')
  await sync()
  await restart()
  await assert.rejects(call('send', { session_id, reason: 'decision', content: '再来' }), /已取消/)
  assert.equal((await sync())[0].state, 'cancelled')
  assert.equal(chief.inbox.nextTurn.length, 0)
})

test('后台作业未结束时不提前验收，多个完成事件只送一次', async t => {
  const { chief, create, sync, jobs, settled } = await setup(t)
  const worker = await create()
  const job = { owner: worker.id, id: 'build', status: 'running' }
  jobs.push(job)
  worker.start()
  worker.end('构建中')
  assert.equal((await sync())[0].state, 'running')
  assert.equal(chief.inbox.nextTurn.length, 0)
  job.status = 'completed'
  settled(job)
  settled(job)
  assert.equal((await sync())[0].state, 'review')
  assert.equal(chief.inbox.nextTurn.length, 1)
})

test('已排队的工作与报告冷启动后只唤醒，已消费的报告不重放', async t => {
  const { chief, create, sync, restart, journal } = await setup(t)
  const worker = await create()
  await restart()
  assert.equal(worker.wakes, 1)
  assert.equal(worker.inbox.nextTurn.length, 1)
  worker.start()
  worker.end()
  await sync()
  const queued = await readFile(journal, 'utf8')
  await restart()
  assert.equal(chief.inbox.nextTurn.length, 1)
  assert.equal(chief.wakes, 1)
  chief.start()
  chief.end()
  await sync()
  // Crash window after Chief's turn/end but before the host journal commit.
  await writeFile(journal, queued)
  await restart()
  assert.equal(chief.inbox.nextTurn.length, 0)
  assert.equal((await sync())[0].state, 'waiting')
})

test('崩溃发生在 Worker 结束与写报告之间，重启后补送一次，不重做任务', async t => {
  const { chief, create, sync, restart, journal, warnings } = await setup(t)
  const worker = await create()
  worker.start()
  const before = await readFile(journal, 'utf8')
  worker.end('完成于上个进程')
  await sync()
  await writeFile(journal, before)
  chief.inbox.nextTurn.length = 0
  chief.events.length = 0
  await restart()
  assert.equal(chief.inbox.nextTurn.length, 1)
  assert.match(chief.inbox.nextTurn[0].content[0].text, /上个进程/)
  assert.equal(worker.inbox.nextTurn.length, 0)
  assert.deepEqual(warnings, [])
})

test('派单后重启遇到中断的模型步骤，保留现场并报告失败', async t => {
  const { chief, create, sync, restart } = await setup(t)
  const worker = await create()
  worker.start()
  worker.status = 'idle'
  await restart()
  assert.equal((await sync())[0].state, 'failed')
  assert.equal(worker.inbox.nextTurn.length, 0)
  assert.match(chief.inbox.nextTurn[0].content[0].text, /中断/)
})

test('补充要求替代排队中的旧报告，人工介入产生的新结果不与旧结果混淆', async t => {
  const { chief, create, sync, call } = await setup(t)
  const worker = await create()
  worker.start()
  worker.end('第一版')
  await sync()
  await call('send', { session_id: worker.id, reason: 'supplement', content: '要 C' })
  assert.equal(chief.inbox.nextTurn.length, 0)
  worker.start()
  worker.end('第二版')
  await sync()
  worker.start({ source: { kind: 'user' }, content: [{type:'text',text:'再核对'}] })
  assert.equal((await sync())[0].state, 'running')
  assert.equal(chief.inbox.nextTurn.length, 0)
  worker.end('第三版')
  await sync()
  assert.equal(chief.inbox.nextTurn.length, 1)
  const notice = chief.inbox.nextTurn[0].content[0].text
  assert.match(notice, /第三版/)
  assert.match(notice, /要 C/)
  assert.doesNotMatch(notice, /第一版|第二版/)
})

test('失败、停止、等用户决定、输出截断与空回复都不视为成功', async t => {
  const { chief, create, sync, call } = await setup(t)
  for (const [reason, text, expected] of [
    ['error', '', 'failed'], ['aborted', '', 'stopped'], ['max-tokens', '半句', 'failed'],
    ['completed', 'NEEDS_DECISION 数据格式？', 'waiting'], ['completed', '', 'waiting'],
  ]) {
    const worker = await create()
    worker.start()
    worker.end(text, { kind: reason })
    assert.equal((await sync()).find(task => task.session_id === worker.id).state, expected)
    chief.start()
    await assert.rejects(call('summary', { session_id: worker.id, summary: '错误结案' }), /仅可验收/)
    chief.end()
    await sync()
  }
})

test('从长记录倒序扫描最新轮，忽略前一轮的文字和推理块', async t => {
  const { create } = await setup(t)
  const worker = await create()
  worker.start()
  worker.end('之前')
  worker.start()
  worker.emit('assistant/message', { turn: 2, message: { content: [{ type: 'thinking', text: '思考' }, { type: 'text', text: '结果' }] } })
  for (let i = 0; i < 70; i++) worker.emit('step/end', { step: i, turn: 2 })
  worker.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal((await lastRound(worker.session)).text, '结果')
})
