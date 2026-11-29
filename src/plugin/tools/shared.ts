import type { PluginRuntimeBridge, WorkspaceTarget } from '../runtime-bridge.js'

export interface AgentSessionLike {
  header?: {
    cwd?: string
  }
}

export interface AgentLike {
  id?: string
  session?: AgentSessionLike
  ctx?: {
    tools?: {
      restrict?: (options: { allow: string[] }) => void
    }
  }
}

export interface ToolExecutionContext {
  agent?: AgentLike
  signal?: AbortSignal
}

export interface UserQuestionOption {
  label: string
  description: string
}

export interface UserQuestionItem {
  id: string
  header: string
  question: string
  options: UserQuestionOption[]
}

export interface UserQuestionAnswer {
  id: string
  selected?: string[]
  custom?: string
}

export interface UserQuestionsService {
  ask(request: {
    agent?: AgentLike
    signal?: AbortSignal
    questions: UserQuestionItem[]
  }): Promise<{ answers?: UserQuestionAnswer[] } | undefined>
}

export interface RegisteredToolDefinition<TArgs = Record<string, unknown>> {
  name: string
  description: string
  parameters: Record<string, unknown>
  output?: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: TArgs, exec: ToolExecutionContext) => Promise<unknown>
}

export interface WorkspaceToolContext {
  tools?: {
    guard?: (fn: (exec: { name: string }) => string | undefined) => void
    register?: <TArgs = Record<string, unknown>>(tool: RegisteredToolDefinition<TArgs>) => void
  }
  systemPrompt?: {
    section?: (config: { name: string; order: number; text: string }) => void
  }
  userQuestions?: UserQuestionsService
  get?: (serviceName: string) => unknown
  on?: (event: string, listener: (payload: { agent?: AgentLike }) => void) => void
}

export const jsonToolOutput = {
  schema: { type: 'object' },
  render: (_: unknown, value: unknown): Array<{ type: 'text'; text: string }> => [
    { type: 'text', text: JSON.stringify(value) }
  ]
}

export function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    required,
    additionalProperties: false
  }
}

export function resolveWorkspaceTarget(
  exec: ToolExecutionContext | undefined,
  bridge: PluginRuntimeBridge
): WorkspaceTarget {
  const cwd = exec?.agent?.session?.header?.cwd
  const target = bridge.workspaceTarget(cwd)
  if (!target) {
    throw new Error('请从已登记主机的运维工作区打开会话')
  }
  return target
}

/**
 * Quote and escape control / bidirectional override characters in untrusted file paths
 * before rendering them in user confirmation prompts.
 */
export function sanitizeDisplayPath(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

export function resolveUserQuestions(ctx: WorkspaceToolContext): UserQuestionsService {
  let svc: UserQuestionsService | undefined
  if (typeof ctx.get === 'function') {
    try {
      svc = ctx.get('userQuestions') as UserQuestionsService | undefined
    } catch {
      svc = undefined
    }
  }
  if (!svc) {
    try {
      svc = ctx.userQuestions
    } catch {
      svc = undefined
    }
  }
  if (!svc || typeof svc.ask !== 'function') {
    throw new Error('当前会话不支持真人确认交互，已取消写入操作')
  }
  return svc
}

export interface ConfirmationPromptInput {
  id: string
  header: string
  question: string
  acceptLabel: string
  acceptDescription: string
  rejectLabel: string
  rejectDescription: string
  acceptedCustomTexts?: string[]
}

export async function askUserConfirmation(
  ctx: WorkspaceToolContext,
  exec: ToolExecutionContext | undefined,
  prompt: ConfirmationPromptInput
): Promise<{ approved: boolean; feedback: string }> {
  const userQuestions = resolveUserQuestions(ctx)
  if (exec?.signal?.aborted) {
    return { approved: false, feedback: '' }
  }
  const reply = await userQuestions.ask({
    agent: exec?.agent,
    signal: exec?.signal,
    questions: [
      {
        id: prompt.id,
        header: prompt.header,
        question: prompt.question,
        options: [
          { label: prompt.rejectLabel, description: prompt.rejectDescription },
          { label: prompt.acceptLabel, description: prompt.acceptDescription }
        ]
      }
    ]
  })

  const answers = reply?.answers
  const answer = Array.isArray(answers) && answers.length === 1 ? answers[0] : undefined
  const typed = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  const labels = Array.isArray(answer?.selected) ? answer.selected : []
  const acceptedCustom = prompt.acceptedCustomTexts ?? [prompt.acceptLabel]

  const approved =
    answer?.id === prompt.id &&
    !exec?.signal?.aborted &&
    ((labels.length === 1 && labels[0] === prompt.acceptLabel && !typed) ||
      (labels.length === 0 && acceptedCustom.includes(typed)))

  return { approved, feedback: typed }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^(\d{2}):(\d{2})$/
const BEIJING_OFFSET_SEC = 8 * 3600

function resolveBeijingDateParts(
  dayInput: string,
  nowMs: number = Date.now()
): { year: number; month: number; day: number; label: string } {
  const trimmed = dayInput.trim()
  const relativeOffsets: Record<string, number> = {
    今天: 0,
    昨天: -1,
    前天: -2
  }
  if (Object.hasOwn(relativeOffsets, trimmed)) {
    const bjNow = new Date(nowMs + BEIJING_OFFSET_SEC * 1000)
    bjNow.setUTCDate(bjNow.getUTCDate() + relativeOffsets[trimmed])
    const year = bjNow.getUTCFullYear()
    const month = bjNow.getUTCMonth() + 1
    const day = bjNow.getUTCDate()
    const label = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return { year, month, day, label }
  }

  const match = DATE_RE.exec(trimmed)
  if (!match) {
    throw new Error('日期格式无效，请使用 YYYY-MM-DD，或传入 今天、昨天、前天')
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`无效日期：${trimmed}`)
  }
  return { year, month, day, label: trimmed }
}

function parseClockMinutes(timeInput: string, allow24: boolean): number {
  const match = TIME_RE.exec(timeInput.trim())
  if (!match) {
    throw new Error(`时间格式无效（需 HH:mm）：${timeInput}`)
  }
  const hh = Number(match[1])
  const mm = Number(match[2])
  if (allow24 && hh === 24 && mm === 0) return 24 * 60
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`时间超出范围：${timeInput}`)
  }
  return hh * 60 + mm
}

export function parseBeijingTimeRange(
  params: {
    day: string
    fromTime?: string
    untilTime?: string
    endDay?: string
  },
  nowMs: number = Date.now()
): { fromTs: number; toTs: number; startLabel: string; endLabel: string } {
  const startDate = resolveBeijingDateParts(params.day, nowMs)
  const endDate = resolveBeijingDateParts(params.endDay ?? params.day, nowMs)
  const fromMin = parseClockMinutes(params.fromTime ?? '00:00', false)
  const untilMin = parseClockMinutes(params.untilTime ?? '24:00', true)

  const fromTs =
    Math.floor(Date.UTC(startDate.year, startDate.month - 1, startDate.day) / 1000) -
    BEIJING_OFFSET_SEC +
    fromMin * 60
  const toTs =
    Math.floor(Date.UTC(endDate.year, endDate.month - 1, endDate.day) / 1000) -
    BEIJING_OFFSET_SEC +
    untilMin * 60

  if (toTs <= fromTs) {
    throw new Error('结束时间必须晚于开始时间')
  }

  return {
    fromTs,
    toTs,
    startLabel: `${startDate.label} ${params.fromTime ?? '00:00'}`,
    endLabel: `${endDate.label} ${params.untilTime ?? '24:00'}`
  }
}

export function formatBeijingTimestamp(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false
  })
}
