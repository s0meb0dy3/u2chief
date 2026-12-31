import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { instruction, lastRound, outcome, reportMessage, reviewTracker, reworkLimit } from './review.js'

function required(value, name, limit = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(name + ' 需要 1 到 ' + limit + ' 个字符')
  }
  return value.trim()
}

function list(values, name, min = 0) {
  if (!Array.isArray(values) || values.length < min || values.length > 20) throw new Error(name + ' 数量不正确')
  return values.map(v => required(v, name, 1000))
}

async function projectFor(registry, target) {
  const matches = registry.list().filter(p => target === p.id ||
    registry.environments.get(p.defaultEnvironmentId)?.resources[0]?.path === target)
  if (matches.length !== 1) throw new Error('请用 project_list 确认唯一的项目 ID 或项目主目录')
  const workspace = matches[0]
  const dir = registry.environments.get(workspace.defaultEnvironmentId)?.resources[0]
  if (!dir || (await registry.environments.unavailable([dir])).length) throw new Error('项目主目录不可用')
  return { project_id: workspace.id, project: dir.path }
}

function view(task) {
  const { session_id, title, project, state, turn, reworks, conclusion } = task
  return { session_id, title, project, state, turn, reworks, reworks_left: reworkLimit - reworks,
    ...!conclusion && ['waiting', 'failed', 'stopped'].includes(state) && task.report &&
      { last_result: task.report.text.slice(0, 500) },
    ...conclusion && { summary: conclusion.summary, deliverables: conclusion.deliverables } }
}

// A session log can outlive the host process. A queued notice, a claimed
// notice and a completed review have different recovery actions.
async function admission(agent, id) {
  if (agent.inbox.nextTurn.some(m => m.id === id)) return 'queued'
  let ended = false
  const { session } = agent
  for (let end = session.seq; end > 0; end -= 64) {
    const events = await session.readEvents(Math.max(0, end - 64), end)
    for (const { type, data } of events.toReversed()) {
      if (type === 'turn/end') ended = true
      if (type === 'turn/start') ended = false
      if (type === 'user/message' && data.id === id) return ended ? 'handled' : 'claimed'
      if (type === 'agent/inbox/spliced' && data.inserted.some(m => m.id === id)) return 'discarded'
    }
  }
  return 'missing'
}

export function createAssignments(ctx, { root, boundId }) {
  const file = join(root, 'assignments.json')
  const tasks = new Map()
  const tracker = reviewTracker(tasks)
  const registry = ctx.workspaceRegistry
  let tail = Promise.resolve(), closed = false, loadError
  const warn = error => ctx.logger.warn('u2chief 任务同步失败', error)

  // Only short ownership, queue and journal operations are serialized here.
  // A running model or a pending approval never holds the queue.
  function enqueue(fn) {
    const work = tail.then(() => {
      if (closed) return
      if (loadError) throw loadError
      return fn()
    })
    tail = work.catch(() => {})
    return work
  }

  async function save(task) {
    const next = { ...task, updated: Date.now() }
    const rows = new Map(tasks).set(next.session_id, next)
    const tmp = file + '.' + randomUUID() + '.tmp'
    await writeFile(tmp, JSON.stringify({ version: 1, tasks: [...rows.values()] }), { flag: 'wx', mode: 0o600 })
    await rename(tmp, file)
    tasks.set(next.session_id, next)
    return next
  }

  async function resolve(id) {
    if (registry.archivedSessionIds.includes(id)) throw new Error('会话已归档，请先在 DSH 恢复它')
    const { agent } = await ctx.sessionController.resolveAgent(id)
    if (!agent || agent.id !== id) throw new Error('原会话不可用，未创建替代会话')
    return agent
  }

  function checkWorker(task, worker) {
    const p = registry.get(task.project_id)
    if (!p?.sessionIds.includes(task.session_id) ||
        registry.environments.mainDirectory(p.defaultEnvironmentId) !== task.project ||
        ctx.workingDirectory.get(worker.session) !== task.project ||
        worker.session.header.agentPreset === 'u2chief') {
      throw new Error('Worker 的项目、目录或模式已改变，已停止派发')
    }
  }

  async function chiefFor(task) {
    if (await boundId() !== task.chief_id) throw new Error('主会话绑定不匹配')
    const chief = await resolve(task.chief_id)
    if (ctx.agentPresets.presetForSession(chief.session) !== 'u2chief' ||
        chief.session.header.cwd !== join(root, 'workspace')) throw new Error('主会话模式或目录已变更')
    return chief
  }

  async function flush(agent) {
    if (!await ctx.sessions.flush(agent.session)) throw new Error('DSH 无法保存会话')
  }

  function jobs(id) {
    return (ctx.jobs?.list(id) ?? []).filter(j => j.owner === id && ['running', 'stopping'].includes(j.status))
  }

  async function deliver(task, recovering = false) {
    const chief = await chiefFor(task)
    if (recovering) {
      const state = await admission(chief, task.report.id)
      if (state === 'queued') return chief.wake()
      if (state === 'handled' || state === 'discarded') return finishReview(task)
      if (state === 'claimed' && chief.status === 'running') return
    }
    if (closed) return
    chief.followup(reportMessage(task))
    await flush(chief)
  }

  async function finishReview(task) {
    // A model that merely stopped talking did not verify the work.
    const state = task.state === 'review' ? 'waiting' : task.state
    await save({ ...task, state, report: { ...task.report, pending: false } })
  }

  async function report(task, turn, result) {
    const chief = ctx.agents.get(task.chief_id)
    if (task.report?.pending) chief?.inbox.remove(task.report.id)
    const pending = await save({ ...task, state: result.state, turn, dispatch: undefined,
      report: { ...result, id: randomUUID(), pending: true } })
    await deliver(pending)
  }

  async function settled(id, recovering = false) {
    const task = tasks.get(id)
    if (!task || !['running', 'review', 'waiting'].includes(task.state)) return
    const worker = await resolve(id)
    if (worker.status !== 'idle') return
    if (task.dispatch && recovering) {
      const state = await admission(worker, task.dispatch.id)
      if (state === 'queued') {
        checkWorker(task, worker)
        worker.wake()
        return
      }
      if (state === 'missing' || state === 'discarded') {
        return report(task, task.turn, { state: 'stopped', text: '派单未送达或已被清除。请确认后继续。' })
      }
    }
    const round = await lastRound(worker.session)
    if (worker.status !== 'idle') return
    if (round && round.turn > task.turn) {
      if (round.reason?.kind === 'completed' && jobs(id).length) return
      await flush(worker)
      return report(task, round.turn, outcome(round))
    }
    if (recovering && task.report?.pending) return deliver(task, true)
    if (recovering && task.state === 'running') return report(task, task.turn, outcome())
  }

  async function dispatch(task, worker, reason, content, signal) {
    checkWorker(task, worker)
    const input = instruction(task, reason, content)
    const update = reason && reason !== 'rework' ? { reason, content } : task.update
    signal.throwIfAborted()
    const next = await save({ ...task, state: 'running', update, conclusion: undefined,
      report: undefined, dispatch: { id: input.id }, reworks: task.reworks + Number(reason === 'rework') })
    if (task.report?.pending) ctx.agents.get(task.chief_id)?.inbox.remove(task.report.id)
    try {
      signal.throwIfAborted()
      worker.followup(input)
    } catch (error) {
      await save({ ...next, state: 'stopped', dispatch: undefined })
      throw error
    }
    await flush(worker)
    return view(next)
  }

  async function create(args, exec, turn) {
    const request = JSON.stringify([exec.agent.id, turn, exec.callId])
    const duplicate = [...tasks.values()].find(t => t.request === request)
    if (duplicate) return view(duplicate)
    const task = {
      request, chief_id: exec.agent.id, title: required(args.title, 'title', 100),
      content: required(args.content, 'content'), user_words: required(args.user_words, 'user_words'),
      done_when: list(args.done_when, 'done_when', 1), turn: 0, reworks: 0,
      ...await projectFor(registry, required(args.project, 'project')),
    }
    exec.signal.throwIfAborted()
    const { sessionId } = await ctx.sessionController.create({ workspaceId: task.project_id })
    const worker = await resolve(sessionId)
    const model = exec.agent.model.current()
    if (model) worker.model.select(model)
    await ctx.sessionController.rename({ sessionId, title: task.title })
    await flush(worker)
    return dispatch({ ...task, session_id: sessionId }, worker, undefined, undefined, exec.signal)
  }

  async function stop(task, state) {
    const worker = await resolve(task.session_id)
    if (worker.id === task.chief_id || worker.session.header.agentPreset === 'u2chief') throw new Error('不能停止主会话')
    const stopped = await save({ ...task, state, dispatch: undefined, report: undefined })
    if (task.report?.pending) ctx.agents.get(task.chief_id)?.inbox.remove(task.report.id)
    worker.cancel({ kind: 'user' })
    for (const job of jobs(worker.id)) ctx.jobs.kill(job.id, worker.id, 'u2chief ' + state)
    await flush(worker)
    return view(stopped)
  }

  async function conclude(task, args, current) {
    if (task.state !== 'review' || task.report?.id !== current?.id) throw new Error('仅可验收本轮的最新 Worker 报告')
    const summary = required(args.summary, 'summary', 3000)
    const passed = (args.outcome ?? 'passed') === 'passed'
    if (!passed && args.outcome !== 'needs_decision') throw new Error('验收结论无效')
    if (passed && !current.proof.length) throw new Error('尚无本轮实际检查记录，请查看交付物或运行验证')
    const worker = await resolve(task.session_id)
    checkWorker(task, worker)
    const latest = await lastRound(worker.session)
    if (latest?.turn !== task.turn || worker.status !== 'idle' || jobs(worker.id).length) {
      throw new Error('Worker 仍在执行或已有更新，请等待最新报告')
    }
    const conclusion = { summary, evidence: passed ? required(args.evidence, 'evidence', 4000) : undefined,
      deliverables: list(args.deliverables ?? [], 'deliverables'), proof: current.proof.slice(), chief_turn: current.turn }
    return view(await save({ ...task, state: passed ? 'completed' : 'waiting', conclusion }))
  }

  async function run(name, args, exec) {
    exec.signal.throwIfAborted()
    const { agent } = exec
    if (agent.session.header.agentPreset !== 'u2chief' || await boundId() !== agent.id ||
        registry.archivedSessionIds.includes(agent.id)) throw new Error('仅允许当前绑定的 Chief 管理任务')
    const current = tracker.current(agent.session)
    if (name === 'assignments') {
      const offset = args.offset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset 无效')
      const rows = [...tasks.values()].filter(t => t.chief_id === agent.id).sort((a, b) => b.updated - a.updated)
      return { tasks: rows.slice(offset, offset + 20).map(view), next_offset: offset + 20 < rows.length ? offset + 20 : null }
    }
    if (current?.id && !['assignment_send', 'assignment_summary'].includes(name)) throw new Error('报告不能启动新任务')
    if (name === 'assignment_create') return create(args, exec, current?.turn)
    const task = tasks.get(args.session_id)
    if (!task || task.chief_id !== agent.id) throw new Error('找不到本主会话派发的任务')
    if (current?.id && (task.report?.id !== current.id || current.worker !== task.session_id)) throw new Error('只能处理当前有效报告')
    if (task.state === 'cancelled') throw new Error('该任务已取消，不可恢复')
    if (name === 'assignment_summary') return conclude(task, args, current)
    if (name === 'assignment_stop' || name === 'assignment_cancel') {
      if (task.state === 'completed') throw new Error('任务已完成')
      return stop(task, name === 'assignment_stop' ? 'stopped' : 'cancelled')
    }
    if (name !== 'assignment_send') throw new Error('未知操作')
    if (args.reason === 'rework') {
      if (task.state !== 'review' || !current?.id) throw new Error('仅可在验收时返工')
      if (task.reworks >= reworkLimit) throw new Error('已返工两次，请用 needs_decision 记录缺口并报告用户')
    } else if (current?.id || !['supplement', 'decision'].includes(args.reason)) {
      throw new Error('自动验收只能使用 rework。其他情况需要用户提出补充要求或给出决定。')
    }
    const worker = await resolve(task.session_id)
    if (args.reason === 'rework' && (worker.status !== 'idle' || (await lastRound(worker.session))?.turn !== task.turn)) {
      throw new Error('Worker 仍在执行或已有更新')
    }
    const result = await dispatch(task, worker, args.reason, required(args.content, 'content'), exec.signal)
    if (args.reason === 'rework') exec.concludeTurn()
    return result
  }

  function observe(session, event) {
    if (session.header.agentPreset === 'u2chief') {
      const ended = tracker.observe(session, event)
      if (ended?.id) enqueue(async () => {
        const task = tasks.get(ended.worker)
        if (task?.report?.id === ended.id) await finishReview(task)
      }).catch(warn)
    } else if (tasks.has(session.id) && (event.type === 'turn/start' ||
        (event.type === 'user/message' && event.data.source.kind === 'user'))) {
      // Users can work directly in a Worker tab. Invalidate an older notice
      // as soon as a new turn starts, even if this turn waits for approval.
      enqueue(async () => {
        const task = tasks.get(session.id)
        if (['running', 'completed', 'cancelled'].includes(task.state)) return
        // A job cancellation notice may wake an ordinary DSH session. Only
        // human input or assignment_send can resume a stopped assignment.
        if (event.type === 'turn/start' &&
            (event.data.turn <= task.turn || ['stopped', 'failed'].includes(task.state))) return
        if (task.report?.pending) ctx.agents.get(task.chief_id)?.inbox.remove(task.report.id)
        await save({ ...task, state: 'running', report: undefined, conclusion: undefined })
      }).catch(warn)
    } else if (event.type === 'turn/end' && tasks.has(session.id)) {
      // turn/end is emitted while the loop is still running. A queued update
      // may start immediately, superseding this round before the driver stops.
      const worker = ctx.agents.get(session.id)
      worker?.whenIdle().then(() => enqueue(() => settled(session.id))).catch(warn)
    }
  }

  async function load() {
    try {
      if (!(await lstat(root)).isDirectory()) throw new Error('Invalid u2chief directory')
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (data.version !== 1 || !Array.isArray(data.tasks)) throw new Error('无法读取任务记录，已保留原文件')
      for (const task of data.tasks) tasks.set(task.session_id, task)
    } catch (error) {
      if (error.code === 'ENOENT') return
      loadError = error
      throw error
    }
  }

  async function recover() {
    const id = await boundId()
    for (const task of tasks.values()) {
      if (closed || task.chief_id !== id) continue
      try {
        if (task.state === 'running' || task.state === 'review') await settled(task.session_id, true)
        else if (task.report?.pending) await deliver(task, true)
      } catch (error) {
        warn(error)
      }
    }
  }

  function start() {
    ctx.on('session/event', observe, { global: true })
    const unsubscribe = ctx.jobs?.events.subscribe({ owners: 'all' }, event => {
      if (event.type === 'settled' && tasks.has(event.job.owner)) {
        enqueue(() => settled(event.job.owner)).catch(warn)
      }
    })
    ctx.effect(() => () => { closed = true; unsubscribe?.() })
    enqueue(load).then(() => enqueue(recover)).catch(warn)
  }

  return {
    start, guard: tracker.guard,
    execute: (name, args, exec) => enqueue(() => run(name, args, exec)),
    recover: () => enqueue(recover),
  }
}
