import { randomUUID } from 'node:crypto'
import { activityDescription } from './assignment-tools.js'

export const inject = ['tools', 'workspaceRegistry', 'u2chiefAssignments']

const string = { type: 'string' }
const integer = { type: 'integer' }
const kinds = ['decision', 'constraint', 'correction', 'open_question', 'context_gap']
const jsonOutput = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function text(value, max, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(name + ' 必须是 1 到 ' + max + ' 个字符的非空文本')
  }
  return value.trim()
}

function boundedInt(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + ' 超出允许范围 ' + min + '–' + max)
  }
  return value
}

function page(items, offset, limit) {
  const end = Math.min(offset + limit, items.length)
  return { offset, total: items.length, next_offset: end < items.length ? end : null }
}

export async function listProjects(registry, { query = '', offset = 0, limit = 40 }, signal) {
  boundedInt(offset, 0, Number.MAX_SAFE_INTEGER, 'offset')
  boundedInt(limit, 1, 80, 'limit')
  const q = query.trim().toLowerCase()
  const matches = []
  const { environments } = registry
  for (const project of registry.list()) {
    const resources = environments.get(project.defaultEnvironmentId)?.resources ?? []
    if (q && ![project.id, project.title, ...resources.map(d => d.path)].some(s => s.toLowerCase().includes(q))) continue
    matches.push({ project, resources })
  }
  const projects = await Promise.all(matches.slice(offset, offset + limit).map(async ({ project, resources }) => {
    signal.throwIfAborted()
    const missing = new Set((await environments.unavailable(resources)).map(d => d.path))
    const directories = resources.map(({ path }) => ({ path, available: !missing.has(path) }))
    return {
      project_id: project.id, name: project.title, workspace_dir: directories[0]?.path ?? null,
      available: directories[0]?.available ?? false, directories,
    }
  }))
  return { projects, ...page(matches, offset, limit) }
}

function questionAnswers(call, message) {
  // Only the fields displayed by DSH's question card belong in search.
  try {
    const { questions } = JSON.parse(call.arguments)
    const { answers } = JSON.parse(message.content[0].text)
    const lines = []
    for (const answer of answers) {
      const question = questions.find(q => q.id === answer.id)?.question
      const selected = [...answer.selected, answer.custom].filter(value => typeof value === 'string' && value.trim())
      if (question && selected.length) lines.push(question + '\n' + selected.join('、'))
    }
    return lines.join('\n')
  } catch {
    return ''
  }
}

// Rebuild only from committed Session events. Drafts, tool internals and
// unsuccessful results never enter the searchable transcript.
function foldRecord(view, event) {
  const { type, seq, data, time } = event
  if (type === 'turn/start') view.pending.clear()
  if (type === 'user/message' && data.source.kind === 'user') {
    const body = data.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (body.trim()) view.messages.push({ message_id: 'u-' + seq, time, role: 'user', text: body })
  }
  if (type === 'tool/call' && ['send_to_user', 'working_state', 'ask_user_question'].includes(data.name)) {
    view.pending.set(seq, data)
  }
  if (type !== 'tool/result') return
  const origin = event.sourceEventSeqs?.[0]
  const call = view.pending.get(origin)
  if (!call) return
  view.pending.delete(origin)
  if (data.error || data.message.isError !== false || data.message.source.kind !== 'tool' ||
      data.message.source.callId !== call.callId || data.turn !== call.turn || data.step !== call.step) return
  if (call.name === 'send_to_user') {
    const sent = data.meta?.u2chief
    if (sent?.callId !== call.callId || !Array.isArray(sent?.messages) ||
        !sent.messages.every(s => typeof s === 'string' && s.trim())) return
    sent.messages.forEach((body, index) => {
      view.messages.push({ message_id: 'a-' + seq + '-' + index, time, role: 'assistant', text: body })
    })
  } else if (call.name === 'ask_user_question') {
    const body = questionAnswers(call, data.message)
    if (body) view.messages.push({ message_id: 'q-' + seq, time, role: 'user', text: body })
  } else {
    const item = data.meta?.u2chiefState
    if (item?.id && kinds.includes(item.kind)) {
      if (item.closed) view.items.delete(item.id)
      else view.items.set(item.id, item)
    }
  }
}

// Per-session incremental cache. Serialize catch-up when multiple read tools
// are called together, so a single committed bubble cannot enter twice.
function sessionReader() {
  const cache = new WeakMap()
  return async function read({ agent, signal }) {
    const session = agent.session
    if (session.header.agentPreset !== 'u2chief') throw new Error('只允许查询 Chief 主会话')
    let view = cache.get(session)
    if (!view || session.seq < view.next) {
      view = { next: 0, messages: [], pending: new Map(), items: new Map(), tail: Promise.resolve() }
      cache.set(session, view)
    }
    const end = session.seq
    const work = view.tail.then(async () => {
      while (view.next < end) {
        signal.throwIfAborted()
        const until = Math.min(view.next + 256, end)
        const events = await session.readEvents(view.next, until)
        for (const event of events) foldRecord(view, event)
        view.next = until
      }
    })
    view.tail = work.catch(() => {})
    await work
    signal.throwIfAborted()
    return view
  }
}

function search(messages, { query, role, offset = 0, limit = 8 }) {
  const terms = text(query, 200, 'query').toLowerCase().split(/\s+/u)
  boundedInt(offset, 0, Number.MAX_SAFE_INTEGER, 'offset')
  boundedInt(limit, 1, 30, 'limit')
  const hits = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (role && role !== message.role) continue
    const body = message.text.toLowerCase()
    if (!terms.every(term => body.includes(term))) continue
    const start = Math.max(0, body.indexOf(terms[0]) - 70)
    hits.push({ ...message, text: message.text.slice(start, start + 240), excerpt_offset: start })
  }
  return { matches: hits.slice(offset, offset + limit), ...page(hits, offset, limit) }
}

function readMessage(messages, { message_id, context = 1, offset = 0 }) {
  const index = messages.findIndex(m => m.message_id === message_id)
  if (index === -1) throw new Error('找不到该消息，请先使用 conversation_search')
  const message = messages[index]
  boundedInt(context, 0, 3, 'context')
  boundedInt(offset, 0, message.text.length, 'offset')
  const end = offset + 6000
  const nearby = m => ({ ...m, text: m.text.slice(0, 500), truncated: m.text.length > 500 })
  return {
    message: { ...message, text: message.text.slice(offset, end) },
    next_offset: end < message.text.length ? end : null,
    before: messages.slice(Math.max(0, index - context), index).map(nearby),
    after: messages.slice(index + 1, index + context + 1).map(nearby),
  }
}

function workingState(items, args) {
  const { action, kind, id } = args
  if (action === 'list') {
    const active = [...items.values()].reverse().filter(entry => !kind || entry.kind === kind)
    const offset = boundedInt(args.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'offset')
    return { entries: active.slice(offset, offset + 20), ...page(active, offset, 20) }
  }
  const previous = items.get(id)
  if (action !== 'add' && !previous) throw new Error('约定不存在或已关闭，请先列出待处理的约定')
  if (action === 'close') return { entry: { ...previous, closed: true } }
  if (action === 'add' && (!kind || id)) throw new Error('新增约定请提供 kind 和 text，ID 由系统分配')
  const body = text(args.text, 1000, 'text')
  return { entry: { id: previous?.id ?? randomUUID(), kind: kind ?? previous.kind, text: body } }
}

function tool(name, description, properties, required, execute, output = jsonOutput) {
  return { name, description, parameters: {
    type: 'object', properties: { description: activityDescription, ...properties }, required, additionalProperties: false,
  }, execute, output }
}

export function apply(ctx) {
  const read = sessionReader()
  ctx.tools.register(tool('project_list',
    '查询 DSH 已登记的工作区和实际目录。query 可按项目名、ID 或路径筛选。按 next_offset 翻页。重名时核对路径。不会切换主会话目录。',
    { query: string, offset: integer, limit: integer }, [],
    (args, exec) => listProjects(ctx.workspaceRegistry, args, exec.signal)))
  ctx.tools.register(tool('conversation_search',
    '搜索当前 Chief 对话的用户原话、已答问卷和已送达气泡。空格分隔多个关键词，结果按时间倒序，按 next_offset 翻页。',
    { query: string, role: { type: 'string', enum: ['user', 'assistant'] }, offset: integer, limit: integer }, ['query'],
    async (args, exec) => search((await read(exec)).messages, args)))
  ctx.tools.register(tool('conversation_read',
    '用 conversation_search 返回的 message_id 获取原文。context 为前后各 0 到 3 条消息。长文用 next_offset 续读。',
    { message_id: string, context: integer, offset: integer }, ['message_id'],
    async (args, exec) => readMessage((await read(exec)).messages, args)))
  ctx.tools.register(tool('working_state',
    'assignments 查询派单 ID、进度和验收结论。约定用 list 查看，add 用 kind、text 新增，update 用 id、text 修改，close 用 id 关闭。',
    { action: { type: 'string', enum: ['list', 'add', 'update', 'close', 'assignments'] }, id: string,
      kind: { type: 'string', enum: kinds }, text: string, offset: integer }, ['action'],
    async (args, exec) => args.action === 'assignments'
      ? ctx.u2chiefAssignments.execute('assignments', args, exec)
      : workingState((await read(exec)).items, args),
    { ...jsonOutput, presentationMeta: (_, result) => result.entry ? { u2chiefState: result.entry } : null }))
}
