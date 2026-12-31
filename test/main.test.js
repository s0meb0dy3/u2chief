import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, mainConversation } from '../index.js'

async function setup(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'u2chief-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const records = new Map()
  const creations = []
  const ctx = {
    profileContext: { name: 'desktop', home },
    workspaceRegistry: { archivedSessionIds: [] },
    tools: { get: name => name === 'assignment_create'
      ? { parameters: { properties: { description: { type: 'string' } } } }
      : ['send_to_user', 'project_list', 'working_state'].includes(name) },
    provide() {},
    effect() {},
    sessions: { flush: async () => true },
    workingDirectory: { get: session => session.header.cwd },
    agentPresets: { presetForSession: session => session.header.agentPreset },
    sessionController: {
      async resolveAgent(id) {
        return records.has(id) ? { agent: records.get(id) } : { error: { code: 'session/not-found' } }
      },
      async create(request) {
        creations.push(request)
        const { sessionId, cwd, agentPreset } = request
        records.set(sessionId, { session: { id: sessionId, header: { cwd, agentPreset } } })
        return { sessionId }
      },
    },
  }
  return { ctx, open: mainConversation(ctx), home, records, creations }
}

test('连续打开与重载复用同一会话，只指定独立目录和 Chief 预设', async t => {
  const { ctx, open, home, creations } = await setup(t)
  const results = await Promise.all(Array.from({ length: 12 }, open))
  const { sessionId } = results[0]
  assert.ok(results.every(r => r.sessionId === sessionId))
  assert.deepEqual(await mainConversation(ctx)(), { sessionId })
  assert.deepEqual(creations, [{
    sessionId, cwd: join(home, 'u2chief', 'workspace'), agentPreset: 'u2chief',
  }])
  assert.equal(await readFile(join(home, 'u2chief', 'main.id'), 'utf8'), sessionId)
})

test('未能持久化时保留预留 ID，重试不会重复创建', async t => {
  const { ctx, home, open, creations } = await setup(t)
  ctx.sessions.flush = async () => false
  await assert.rejects(open(), /persistence/)
  await assert.rejects(readFile(join(home, 'u2chief', 'main.id')), { code: 'ENOENT' })
  ctx.sessions.flush = async () => true
  const result = await mainConversation(ctx)()
  assert.equal(result.sessionId, creations[0].sessionId)
  assert.equal(creations.length, 1)
})

test('找不到、归档、模式或目录变更时都不换绑', async t => {
  const { ctx, open, records, creations } = await setup(t)
  const { sessionId } = await open()
  ctx.workspaceRegistry.archivedSessionIds.push(sessionId)
  assert.deepEqual(await open(), { error: 'archived' })
  ctx.workspaceRegistry.archivedSessionIds.pop()
  ctx.workingDirectory.get = () => '/another-project'
  assert.deepEqual(await open(), { error: 'mismatch' })
  ctx.workingDirectory.get = session => session.header.cwd
  ctx.agentPresets.presetForSession = () => 'standard'
  assert.deepEqual(await open(), { error: 'mismatch' })
  records.clear()
  assert.deepEqual(await open(), { error: 'missing' })
  assert.equal(creations.length, 1)
})

test('拒绝被软链接重定向到项目目录的工作目录', async t => {
  const { home, open, creations } = await setup(t)
  await mkdir(join(home, 'u2chief'))
  await symlink(home, join(home, 'u2chief', 'workspace'))
  await assert.rejects(open(), /directory/)
  assert.equal(creations.length, 0)
})

test('Chief 被换成执行模式时中止该步，普通会话正常执行', async t => {
  const { ctx, open, records } = await setup(t)
  let check
  ctx.on = (name, handler) => { if (name === 'agent/pre-step') check = handler }
  ctx.connection = { fetch: { register() {} } }
  apply(ctx)
  const agent = records.get((await open()).sessionId)
  const next = () => 'allowed'
  assert.equal(await check({ agent }, next), 'allowed')
  ctx.agentPresets.presetForSession = () => 'standard'
  await assert.rejects(check({ agent }, next), /协调/)
  const ordinary = { session: { header: { agentPreset: 'standard' } } }
  assert.equal(await check({ agent: ordinary }, next), 'allowed')
})

test('识别旧版及缺少活动描述的派单预设，重载不新建会话', async t => {
  const { ctx, open, creations } = await setup(t)
  const { sessionId } = await open()
  const current = ctx.tools
  ctx.tools = { get: name => name === 'send_to_user' }
  assert.deepEqual(await open(), { error: 'reload' })
  ctx.tools = { get: () => ({ parameters: { properties: {} } }) }
  assert.deepEqual(await open(), { error: 'reload' })
  ctx.tools = current
  assert.deepEqual(await open(), { sessionId })
  assert.equal(creations.length, 1)
})
