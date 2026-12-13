/** Temporary side conversations for DSH 0.3.0-rc.1. Native forks, composer,
 * and tools; no persistence handle, workspace membership, or parent syncing. */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hideSideHistory, prepareSideFork } from './runtime.js'

export const name = 'side-chat'

/** The side Agent table and the Web carrier of the private channel. */
export const inject = ['agents', 'agentLoop', 'sessionData', 'sessions', 'sessionController', 'sessionQuery', 'systemPrompt', 'workingDirectory', 'tools']

/** Client ⇄ Host channel for context attachment. */
const CHANNEL = '/side-chat'

/**
 * 侧聊只在**显式关闭**时销毁：没有任何按时间回收的路径。
 * 窗口掉线、刷新、休眠、Host 收不到持有者，都不再触发 dispose，
 * 只要标签没被关掉，这段侧聊就一直活着（代价是宿主重启才清理）。
 */

const SIDE_CHAT_RULES = readFileSync(new URL('./prompts/AGENTS.md', import.meta.url), 'utf8')

/**
 * Read one Host service without property access; request handlers run outside
 * the plugin fiber, where `ctx.<service>` would throw "without inject".
 * @param {*} ctx Host context.
 * @param {string} name service name.
 * @returns {*} the service, or undefined.
 */
function service(ctx, name) {
  return ctx.get(name)
}

/**
 * Install the context-attachment channel.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const attached = new Map()
  const opening = new Map()
  const clients = new Map()

  ctx.effect(() => hideSideHistory(ctx, attached), 'side-chat: transient history boundary')
  ctx.effect(() => async () => {
    await Promise.all([...attached.values()].filter((binding) => binding.handle !== undefined).map((binding) => closeSideChat(attached, opening, binding)))
    for (const finish of clients.values()) {
      finish()
    }
  }, 'side-chat: dispose transient agents')

  ctx.inject(['connection', 'webServer'], (scope) => {
    // DSH authenticates the route and validates the RPC envelope before dispatch.
    scope.connection.rpc.handle(CHANNEL, (endpoint, payload, signal) => {
      if (endpoint === 'hold') return holdClient(clients, attached, payload, signal)
      return dispatch(ctx, attached, opening, endpoint, payload)
    })
  })
}

/** Expected, Client-addressable failure. */
class SideChatError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SideChatError'
    this.code = code
    this.details = details
  }
}

// A disconnected window drops its claims, never the temporary conversations.
async function holdClient(clients, attached, payload, signal) {
  const clientId = readString(payload, 'clientId')
  if (clientId === undefined || clients.has(clientId)) {
    return { ok: false, error: { code: 'side-chat/bad-request', message: 'Invalid or duplicate clientId', details: {} } }
  }
  await new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish)
      clients.delete(clientId)
      for (const binding of attached.values()) binding.holders.delete(clientId)
      resolve()
    }
    clients.set(clientId, finish)
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
  })
  return { ok: true, value: { closed: true } }
}

/** Plugin-owned transient side chats. Repeated transport requests are idempotent. */
async function dispatch(ctx, attached, opening, endpoint, payload) {
  try {
    if (endpoint === 'cancel-open') {
      const requestId = readString(payload, 'requestId')
      if (requestId === undefined) {
        throw new SideChatError('side-chat/bad-request', 'requestId is required')
      }
      const pending = opening.get(requestId)
      if (pending !== undefined) {
        const { childId } = await pending
        const binding = attached.get(childId)
        if (binding !== undefined) {
          await closeSideChat(attached, opening, binding)
        }
      }
      return { ok: true, value: { cancelled: true } }
    }
    if (endpoint === 'open') {
      const parentSessionId = readString(payload, 'parentSessionId')
      const requestId = readString(payload, 'requestId')
      if (parentSessionId === undefined || requestId === undefined) {
        throw new SideChatError('side-chat/bad-request', 'parentSessionId and requestId are required')
      }
      if (!opening.has(requestId)) {
        const task = openSideChat(ctx, attached, parentSessionId, requestId)
        opening.set(requestId, task)
        task.catch(() => opening.delete(requestId))
      }
      return { ok: true, value: await opening.get(requestId) }
    }
    const childId = readString(payload, 'childId')
    if (childId === undefined) {
      throw new SideChatError('side-chat/bad-request', 'childId is required')
    }
    const binding = attached.get(childId)
    if (endpoint === 'close' && binding === undefined) {
      return { ok: true, value: { closed: true } }
    }
    if (binding === undefined || binding.handle === undefined) {
      throw new SideChatError('side-chat/expired', '这段临时侧聊已结束，请新建侧聊。')
    }
    if (endpoint === 'attach') {
      if (binding.parentSessionId !== readString(payload, 'parentSessionId')) {
        throw new SideChatError('side-chat/wrong-parent', '侧聊不属于当前主对话。')
      }
      const clientId = readString(payload, 'clientId')
      if (clientId === undefined) {
        throw new SideChatError('side-chat/bad-request', 'clientId is required')
      }
      binding.holders.add(clientId)
      return { ok: true, value: describe(binding) }
    }
    if (endpoint === 'probe') {
      // 只回答「还活着吗」：不登记 holder。
      // 客户端用它筛掉重载后指向已不存在会话的陈旧记录。
      return { ok: true, value: describe(binding) }
    }
    if (endpoint === 'release') {
      binding.holders.delete(readString(payload, 'clientId'))
      // 丢掉持有者但不销毁：侧聊只由 close 端点结束。
      return { ok: true, value: { released: true } }
    }
    if (endpoint === 'close') {
      await closeSideChat(attached, opening, binding)
      return { ok: true, value: { closed: true } }
    }
    throw new SideChatError('side-chat/bad-request', `unknown endpoint ${JSON.stringify(endpoint)}`)
  } catch (error) {
    return { ok: false, error: {
      code: error instanceof SideChatError ? error.code : 'side-chat/internal',
      message: error instanceof Error ? error.message : String(error),
      details: error instanceof SideChatError ? error.details : {},
    } }
  }
}

function describe(binding) {
  return {
    childId: binding.childId,
    index: binding.index,
    inheritedTurns: binding.inheritedTurns,
  }
}

async function openSideChat(ctx, attached, parentSessionId, requestId) {
  const parent = service(ctx, 'agents').get(parentSessionId)
  if (parent === undefined) {
    throw new SideChatError('side-chat/parent-unavailable', '主对话尚未就绪，请稍后重试。')
  }
  // `attached` 的 key 是子会话 id：父会话本身是侧聊子会话时，说明这是侧聊套侧聊。
  // 同一个主对话下开多个侧聊是允许的，index 会接着编号。
  if (attached.has(parentSessionId)) {
    throw new SideChatError('side-chat/nested', '侧聊中不能再创建侧聊。')
  }
  const childId = `side-chat-${randomUUID()}`
  const index = [...attached.values()].filter((value) => value.parentSessionId === parentSessionId).length + 1
  const binding = { childId, parentSessionId, requestId, index, holders: new Set() }
  attached.set(childId, binding)
  try {
    const cwd = parent.ctx.get('workingDirectory').get(parent.session)
    const agentOptions = modelOptions(parent.session.requestHeader()?.config ?? parent.options)
    const data = prepareSideFork(service(ctx, 'sessionData'), parent.session, childId, cwd)
    binding.inheritedTurns = data.snapshotEvents().filter((event) => event.type === 'turn/start').map((event) => event.data.turn)
    const setup = (scope, agent) => {
      scope.get('agentPresets')?.composeFrom(scope, parent.ctx)
      agent.inbox.clear()
      agent.session.append('working-directory/change', { cwd })
      const sandbox = parent.ctx.get('sandboxPolicy')
      if (sandbox !== undefined) {
        agent.session.append('sandbox/mode', { mode: sandbox.resolve({ session: parent.session }).mode, source: 'delegation' })
      }
      const approval = parent.ctx.get('approval')
      if (approval !== undefined) {
        agent.session.append('approval/policy', { policy: approval.effectivePolicy(parent.session) })
      }
      scope.get('systemPrompt').section({ name: 'side-chat:instructions', order: 10300, text: SIDE_CHAT_RULES, interpolate: false })
      // A model must never turn inherited pending work into an active task.
      agent.inject({
        id: randomUUID(), role: 'user', source: { kind: 'side-chat:boundary' },
        content: [{ type: 'text', text: SIDE_CHAT_RULES }],
      })
      scope.get('tools').guard((execution) => {
        if (/(?:^|[_.-])(?:subagent|spawn_agent|list_agents|wait_agent|send_message|interrupt_agent|followup_task|send_message_to_agent)(?:$|[_.-])/i.test(execution.name)) {
          return 'Sub-agents are off-limits in this side conversation.'
        }
        if (execution.name === 'create_worktree') {
          return 'Open the main chat to create a worktree.'
        }
        return undefined
      })
    }
    binding.ready = service(ctx, 'agents').createFromData(data, { mode: 'create', agentOptions, setup })
    binding.handle = await binding.ready
    return describe(binding)
  } catch (error) {
    attached.delete(childId)
    throw error
  }
}

async function closeSideChat(attached, opening, binding) {
  if (binding.closing !== undefined) {
    return binding.closing
  }
  binding.closing = (async () => {
    try {
      const handle = await binding.ready
      await handle.dispose()
      attached.delete(binding.childId)
      opening.delete(binding.requestId)

    } finally {
      binding.closing = undefined
    }
  })()
  return binding.closing
}

function modelOptions(config) {
  return {
    provider: config.provider,
    model: config.model,
    ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
    ...config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens },
  }
}

function readString(payload, key) {
  if (typeof payload !== 'object' || payload === null) {
    return undefined
  }
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}
