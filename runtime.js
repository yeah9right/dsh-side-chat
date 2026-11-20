/**
 * DSH 0.2.2-rc.3 adapters for memory-only forks with the native composer.
 *
 * 与上游 2.0.2 的差异（本仓库改造点）：
 *  - 0.2.2-rc.3 的 AgentLoop 已移除 `setupAndPublish`，改为内部 `initializeAgent`。
 *  - `initializeAgent(ownerCtx, { session, agentOptions, source, setup })` 不传
 *    `stored` 时不会申请持久化写句柄，因此侧聊始终只存在于内存里。
 */

/** 用 prepare 替换 create，让 fork 出来的 session 不进 store、不发 session/created。 */
export function prepareSideFork(sessions, parent, childId) {
  const store = new Proxy(sessions, {
    get(target, key, receiver) {
      if (key === 'create') {
        return (id, options) => target.prepare(id, options)
      }
      return Reflect.get(target, key, receiver)
    },
  })
  return store.fork(parent, undefined, childId)
}

/**
 * 用 AgentLoop 的原生初始化事务发布一个内存态 Agent。
 *
 * 关键点：`stored` 缺省 —— 不 open 任何写句柄，`session/event` 只进内存，
 * 不会产生 JSONL。绝不"先落盘再删"。
 */
export async function publishSideAgent(ctx, session, options, setup) {
  const loop = ctx.get('agentLoop')
  return loop.initializeAgent(ctx, {
    session,
    agentOptions: options,
    source: 'startup',
    setup,
  })
}

/** 让临时侧聊不出现在会话列表、搜索结果与导航摘要里。 */
export function hideSideHistory(ctx, bindings) {
  const list = ctx.get('sessionController').listState
  const original = list.summaryFor
  const query = ctx.get('sessionQuery')
  const corpus = query._corpus
  const listSessions = corpus.listSessions
  const searchSessions = query.searchSessions
  corpus.listSessions = async function (...args) {
    return (await listSessions.apply(this, args)).filter((record) => !bindings.has(record.header.id))
  }
  // SQLite 搜索有自己的 live 索引。游标仍指原页，调用方可以越过被过滤的空页继续翻。
  if (searchSessions !== undefined) {
    query.searchSessions = async function (...args) {
      const page = await searchSessions.apply(this, args)
      return { ...page, items: page.items.filter((hit) => !bindings.has(hit.header.id)) }
    }
  }
  list.summaryFor = function (session) {
    const summary = original.call(this, session)
    if (!bindings.has(session.id)) {
      return summary
    }
    // DSH 的列表里只有一个现成的隐藏标记。只改导航摘要，不动真实 header：
    // 真实 header 必须保留正常的 prompt/model/附件路由。省略 parentSessionId
    // 可以避免 Client 的 SessionManager 编造出子智能体续接地址。
    const { parentSessionId: _parentSessionId, ...fields } = summary
    return { ...fields, origin: 'subagent' }
  }
  return () => {
    list.summaryFor = original
    corpus.listSessions = listSessions
    if (searchSessions !== undefined) {
      query.searchSessions = searchSessions
    }
  }
}
