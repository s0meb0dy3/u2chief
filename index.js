import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAssignments } from './assignments.js'

export const inject = [
  'profileContext', 'connection', 'sessionController', 'sessions',
  'workingDirectory', 'agentPresets', 'workspaceRegistry', 'tools', 'agents', 'jobs',
]

const preset = 'u2chief'

function profileRoot({ profileContext: profile }) {
  return join(profile.name === 'desktop' ? profile.home : profile.dir, preset)
}

async function directory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid u2chief directory')
  return realpath(path)
}

async function readId(path) {
  try {
    const id = (await readFile(path, 'utf8')).trim()
    if (!/^session-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
      throw new Error('Invalid u2chief session ID')
    }
    return id
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

// A pending ID survives failed responses. Only a confirmed, durable Session
// graduates to main.id. A missing *confirmed* Session must never be recreated.
export function mainConversation(ctx) {
  const root = profileRoot(ctx)
  const binding = join(root, 'main.id')
  const pending = join(root, 'pending.id')
  let opening

  async function open() {
    const base = await directory(root)
    const cwd = await directory(join(base, 'workspace'))
    const saved = await readId(binding)
    let id = saved ?? await readId(pending)
    if (!id) {
      id = 'session-' + randomUUID()
      await writeFile(pending, id, { flag: 'wx', mode: 0o600 })
    }
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) return { error: 'archived' }

    const controller = ctx.sessionController
    let result = await controller.resolveAgent(id)
    if (!saved && result.error?.code === 'session/not-found') {
      const created = await controller.create({ sessionId: id, cwd, agentPreset: preset })
      if (created.sessionId !== id) return { error: 'mismatch' }
      result = await controller.resolveAgent(id)
    }
    if (result.error?.code === 'session/not-found') return { error: 'missing' }
    if (result.error) throw result.error

    const { session } = result.agent
    if (session.id !== id || session.header.cwd !== cwd ||
        ctx.workingDirectory.get(session) !== cwd ||
        ctx.agentPresets.presetForSession(session) !== preset) return { error: 'mismatch' }

    // Older live agents may keep the previous preset until DSH restarts.
    const dispatch = ctx.tools.get('assignment_create', result.agent)
    if (!dispatch?.parameters?.properties?.description ||
        !['send_to_user', 'project_list', 'working_state'].every(name => ctx.tools.get(name, result.agent))) {
      return { error: 'reload' }
    }

    if (!saved) {
      if (!await ctx.sessions.flush(session)) throw new Error('Session persistence unavailable')
      await rename(pending, binding)
    }
    return { sessionId: id }
  }

  return () => opening ??= open().finally(() => { opening = undefined })
}

export function apply(ctx) {
  const open = mainConversation(ctx)
  const root = profileRoot(ctx)
  const tasks = createAssignments(ctx, { root, boundId: () => readId(join(root, 'main.id')) })
  ctx.provide('u2chiefAssignments', tasks)
  tasks.start()
  // A blank DSH conversation may still expose its mode picker. Do not let a
  // different preset run a model step inside a conversation created for Chief.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const { session } = agent
    if (session.header.agentPreset === preset && ctx.agentPresets.presetForSession(session) !== preset) {
      throw new Error('u2chief 主会话需要使用专属协调预设。请从左栏重新打开 u2chief。')
    }
    return next()
  }, { global: true })

  // The exact route is owner-only in DSH. Its caller supplies no ID, path or preset.
  ctx.connection.fetch.register({
    path: '/api/u2chief.open',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch() {
      try {
        const result = await open()
        if (result.sessionId) tasks.recover().catch(error => ctx.logger.warn('u2chief 恢复任务失败', error))
        return Response.json(result)
      } catch (error) {
        ctx.logger.warn('u2chief 主会话打开失败', error)
        return Response.json({ error: 'failed' }, { status: 500 })
      }
    },
  })
}
