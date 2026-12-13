import { createRequire } from 'node:module'

// Resolve the desktop Host's own SDK, including when this plugin is linked
// outside the profile. A second installed SDK may have different state keys.
const host = createRequire(process.argv[1])

export function prepareSideFork(service, parent, childId, cwd) {
  const { ArraySessionData, buildForkCreation } = host('@deepseek-ai/dsh-session-data')
  const { buildSessionHeader, checkSessionLog } = host('@deepseek-ai/dsh-session')
  const source = parent.readonlyView()
  const meta = { cwd, agentPreset: parent.header.agentPreset }
  // The normal source.fork() opens a persistent write handle. Reuse only its
  // seed builder, including interrupted-turn closers, then keep the log in RAM.
  const { header, options } = source.isEmpty
    ? { header: buildSessionHeader(childId, meta), options: {} }
    : buildForkCreation(source, childId, { at: source.seq - 1, meta })
  const log = checkSessionLog(childId, header, options.seed, options.inheritedEventCount, 'snapshot')
  return new ArraySessionData(log, service)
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
