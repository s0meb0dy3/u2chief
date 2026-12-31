// Optional macOS integration test, run with npm run test:dsh. The installed
// DSH host mounts the actual bundle, including the normal Worker preset.
// All model responses and the Worker's two file revisions are fixtures.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const scope = path.resolve(path.dirname(process.execPath), '../Resources/app.asar/dsh/node_modules/@deepseek-ai')
const projectDir = path.dirname(__dirname)
const original = process.cwd()
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'u2chief-runtime-')))
const mod = name => require(path.join(scope, 'dsh-' + name))

async function run() {
  process.chdir(temp)
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'TMPDIR', 'ELECTRON_RUN_AS_NODE', 'LANG'].includes(key)) delete process.env[key]
  }
  Object.assign(process.env, {
    HOME: temp, DSH_HOME: path.join(temp, 'dsh'), DSH_AGENTS_HOME: path.join(temp, 'rules'),
    DSH_TELEMETRY_DISABLED: '1',
  })
  const boot = require(path.join(scope, 'dsh/lib/profile-boot.js'))
  const prof = boot.prepareProfile('web', true)
  const manifest = path.join(prof.dir, 'package.json')
  const profile = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  profile.dependencies.u2chief = 'link:' + projectDir
  profile.dsh.profile.bundles.push('u2chief')
  fs.mkdirSync(path.join(prof.dir, 'node_modules'), { recursive: true })
  fs.symlinkSync(projectDir, path.join(prof.dir, 'node_modules/u2chief'), 'dir')
  fs.writeFileSync(manifest, JSON.stringify(profile))
  const { ctx } = await boot.runProfile({
    environment: mod('app-boot').loadLayeredEnv('dsh'), profile: 'web', patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
  })
  try {
    await exercise(ctx, prof.dir)
    if (process.argv.includes('--inspect-ui')) {
      console.log('按回车关闭测试环境，五分钟后自动结束。')
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 300000)
        process.stdin.once('data', () => { clearTimeout(timer); resolve() })
      })
      process.stdin.pause()
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function exercise(ctx, profileDir) {
  const { LlmAdapter, createUserMessage } = mod('llm')
  const { mainConversation } = require('../index.js')
  const project = path.join(temp, 'sample')
  fs.mkdirSync(project)
  const workspace = await ctx.workspaceRegistry.create(project, '样例工程')
  const file_path = path.join(project, 'deliverable.txt')
  const { sessionId } = await mainConversation(ctx)()
  const chief = ctx.agents.get(sessionId)
  const model = { provider: 'offline', model: 'test' }
  const user_words = '在样例工程交付两项测试结果'
  const plan = { title: '记录测试', project, content: user_words, user_words, done_when: ['记录 A 和 B 两项测试结果'],
    description: '安排样例工程的测试记录' }
  let calls = 0, workerRuns = 0, workerId
  const received = [], reports = [], failures = [], verified = [], actions = []
  let blocked = 0, inspecting = false
  ctx.on('session/event', (session, { type, data }) => {
    if (type === 'tool/result') {
      if (data.message.isError) {
        if (data.message.content[0]?.text.includes('先单独调用 send_to_user')) blocked++
        else failures.push(data.message.content[0]?.text)
      }
      if (data.meta?.u2chiefTask) workerId = data.meta.u2chiefTask.session_id
      if (data.meta?.u2chief) {
        received.push(...data.meta.u2chief.messages)
        actions.push('sent')
      }
    }
    if (type === 'user/message' && data.source.kind === 'u2chief-assignment') actions.push('worker')
    if (type === 'user/message' && data.source.kind === 'u2chief-task-report') {
      reports.push([session.id, data.source.worker_turn])
    }
    if (type === 'turn/end' && data.reason.kind !== 'completed') failures.push(data.reason)
  }, { global: true })

  const send = content => ['send_to_user', { content, end_turn: true }]
  class Offline extends LlmAdapter {
    async listModels(provider) { return [{ provider, id: 'test', name: 'offline' }] }
    async *stream({ messages }) {
      const filtered = messages.filter(m =>
        ['user', 'u2chief-task-report', 'u2chief-assignment', 'u2chief-retry', 'tool'].includes(m.source?.kind))
      const kind = filtered.findLast(m => m.role === 'user')?.source.kind
      const previous = filtered.at(-1)
      if (++calls > 36) throw new Error('Unexpected model loop')
      if (!kind || kind === 'u2chief-assignment') {
        let text = '测试' // Host title generation.
        if (kind) {
          const result = ++workerRuns === 1 ? 'A' : 'A B'
          fs.writeFileSync(file_path, result)
          text = '完成 ' + file_path + ' 结果 ' + result
        }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      let tool
      if (kind === 'user') {
        if (inspecting) {
          if (filtered.some(m => m.source.kind === 'u2chief-assignment')) {
            await new Promise(resolve => setTimeout(resolve, 6500))
            yield { type: 'text-delta', index: 0, text: '两项测试都已记录。' }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const ask = filtered.findLast(m => m.role === 'user').content[0].text.includes('提问')
          if (previous.role === 'user') {
            tool = ['send_to_user', { content: ask ? '我先确认一下检查范围。' : '我查一下样例工程的任务进度。' }]
          } else if (previous.content[0].text.includes('"delivered":true')) {
            tool = ask ? ['ask_user_question', { questions: [{ id: 'scope', question: '这次需要检查哪些文件？' }] }]
              : ['working_state', { action: 'assignments', description: '核对样例工程的两项测试结果' }]
          } else {
            if (!ask) await new Promise(resolve => setTimeout(resolve, 18000))
            tool = send(ask ? '已确认检查范围。' : '两项测试都已完成，记录里有 A 和 B。')
          }
        } else if (previous.role === 'user') {
          // A model that forgets the opening must not dispatch anything.
          tool = ['assignment_create', plan]
        } else if (!received.length) {
          tool = ['send_to_user', { content: '我来安排记录，完成后会核对两项结果。', end_turn: false }]
        } else {
          tool = workerId ? send('样例工程的记录任务已派发。') : ['assignment_create', plan]
        }
      } else if (kind !== 'u2chief-task-report') {
        throw new Error('Unexpected input ' + kind)
      } else if (previous.role === 'user') {
        tool = ['read', { file_path }]
      } else if (previous.content[0].text.includes('"state":"completed"')) {
        tool = send('已读回清单，A 和 B 两项都已记录。')
      } else {
        const value = previous.content[0].text.match(/1: (A(?: B)?)/)?.[1]
        verified.push(value)
        tool = value === 'A'
          ? ['assignment_send', { session_id: workerId, reason: 'rework', content: '缺少 B，请补齐' }]
          : ['assignment_summary', { session_id: workerId, summary: '已核对 A 和 B',
            evidence: '读回文件，内容 ' + value, deliverables: [file_path] }]
      }
      yield { type: 'tool-call-delta', index: 0, id: 'call-' + calls, name: tool[0], argumentsDelta: JSON.stringify(tool[1]) }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }
  ctx.llm.registerAdapter([model.provider], new Offline())
  chief.model.select(model)
  chief.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: user_words }] }))
  const end = Date.now() + 8000
  while (Date.now() < end && received.length < 3 && !failures.length) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual(failures, [])
  assert.equal(blocked, 1)
  assert.equal(actions[0], 'sent')
  assert.equal(workerRuns, 2)
  assert.deepEqual(workspace.sessionIds, [workerId])
  assert.deepEqual(reports, [[sessionId, 1], [sessionId, 2]])
  assert.deepEqual(verified, ['A', 'A B'])
  assert.deepEqual(received, ['我来安排记录，完成后会核对两项结果。', '样例工程的记录任务已派发。', '已读回清单，A 和 B 两项都已记录。'])
  assert.equal(ctx.agents.get(workerId).session.header.cwd, project)
  assert.equal(ctx.tools.get('assignment_create', ctx.agents.get(workerId)), undefined)
  await chief.whenIdle()
  await ctx.u2chiefAssignments.recover()
  const [task] = JSON.parse(fs.readFileSync(path.join(profileDir, 'u2chief/assignments.json'), 'utf8')).tasks
  assert.equal(task.state, 'completed')
  assert.equal(task.reworks, 1)
  assert.equal(task.report.pending, false)
  assert.equal(task.conclusion.proof[0].name, 'read')
  inspecting = process.argv.includes('--inspect-ui')
  console.log('DSH 验证通过。首次越序派单已拦截，首句送达后派发一个 Worker，返工后通过验收。')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => {
  process.chdir(original)
  fs.rmSync(temp, { recursive: true, force: true })
})
