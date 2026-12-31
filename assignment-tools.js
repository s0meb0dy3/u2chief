// Only mounted in the Chief preset. The host owns the task records and listens
// across sessions, even when the user is looking at a different conversation.
export const inject = ['tools', 'u2chiefAssignments']

export const activityDescription = {
  type: 'string', description: '可选。给用户看的当前动作，例如“查询两个项目的进度”。简短描述正在做的事，避免内部编号、命令和敏感信息。',
}
const string = { type: 'string', minLength: 1 }
const strings = { type: 'array', items: string }
const session_id = { ...string, description: 'assignment_create 返回的 Worker 会话 ID。' }
const content = { ...string, description: '独立可理解的工作要求、材料位置和限制。' }
const specs = [
  ['assignment_create', '在 project_list 已登记的项目里派发独立的普通 DSH 会话。成功后立即返回，不要等待。仅在用户明确交办时使用。',
    { project: { ...string, description: 'project_list 返回的 workspace_dir 绝对路径或 project_id。' },
      title: { ...string, maxLength: 100 }, content,
      user_words: { ...string, description: '与本任务相关的用户原话，保留限制。' },
      done_when: { ...strings, minItems: 1, maxItems: 20, description: '逐条给出可验证的完成标准。' } },
    ['project', 'title', 'content', 'user_words', 'done_when']],
  ['assignment_send', '在原 Worker 会话继续。rework 说明验收差距，supplement 追加用户要求，decision 传达用户决定或恢复已停止的任务。自动返工最多两次。',
    { session_id, content, reason: { type: 'string', enum: ['rework', 'supplement', 'decision'] } },
    ['session_id', 'content', 'reason']],
  ['assignment_stop', '停止本任务的执行和后台作业，保留原会话，可用 assignment_send 恢复。',
    { session_id }, ['session_id']],
  ['assignment_cancel', '用户明确取消任务时使用。停止执行，永久关闭该派单，保留会话历史。',
    { session_id }, ['session_id']],
  ['assignment_summary', '逐项核验本次报告后记录结论。passed 需要本轮实际检查及 evidence。无法验证或需要用户决定时填 needs_decision，写明缺口，不会结案。随后另用 send_to_user 告知用户。',
    { session_id, outcome: { type: 'string', enum: ['passed', 'needs_decision'] },
      summary: string, evidence: { ...string, description: '具体检查位置、实测结果或关键数值，不能复述 Worker 的自评。' },
      deliverables: { ...strings, description: '核对过的实际交付物路径或链接。' } },
    ['session_id', 'summary']],
]

export function apply(ctx) {
  const service = ctx.u2chiefAssignments
  for (const [name, description, properties, required] of specs) {
    ctx.tools.register({
      name, description,
      parameters: { type: 'object', properties: { description: activityDescription, ...properties }, required, additionalProperties: false },
      execute: (args, exec) => service.execute(name, args, exec),
      output: {
        schema: { type: 'object' },
        render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
        presentationMeta: (_, value) => ({ u2chiefTask: { session_id: value.session_id, state: value.state } }),
      },
    })
  }
  ctx.tools.guard(exec => service.guard(exec))
}
