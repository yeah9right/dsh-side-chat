# 更新日志

## 未发布 — 适配 DSH Desktop 0.3.0-rc.1

- 使用宿主 RPC 注册侧聊通道，修复新建侧聊时的 HTTP 500。
- 使用新版会话数据接口创建内存快照，保留主聊上下文和模型设置。
- 恢复标题栏「更多操作」中的「新建侧聊」入口。
- 订阅对话内容，修复只显示生成状态、看不到消息的问题。重连时根据侧聊自身的轮次恢复显示。
- 当前分支需要 DSH 0.3。使用 DSH 0.2.2 的用户可继续使用插件 2.1.4。

## 2.1.4 — 侧聊不再因为「闲太久」或「掉线」而结束

2.1.1 到 2.1.3 一直在打补丁：先是让掉线的侧聊别立刻消失，再是宽限 60 秒回收，再是 45 秒体检一次、发现死了就显示「已结束」。但这些都是「怎么优雅地结束」，根子上的问题是**它本来就不该自己结束**。你要的是「只要我不关，它就一直在」，而这版把三条自动结束的路全拆了。

### 改了什么

**Host（`index.js`）**

- 删掉 `HOLD_GRACE_MS`、`scheduleReclaim()`、`cancelReclaim()`、`graceTimer`。**没有任何按时间回收的路径了。**
- 窗口断开（`res.once('close')`）只丢掉持有者，不销毁侧聊。
- `release` 端点同理：最后一个持有者走了也不回收。
- 现在真正会 `dispose` 的只剩两处：`close` 端点（用户点关闭或关掉标签），以及宿主进程退出。

**Client（`client.js`）**

- 删掉 `expireAll()`。窗口的长连接断了不再把全部侧聊标成过期。
- 重连永不放弃：`RECONNECT_DELAYS`（`400/800/1600/3200/6400/12800ms`）用完后改按 `RECONNECT_CEILING = 30_000` 一直重试。以前重试用尽就全量过期，现在退避只是节奏，不是放弃条件。
- 保留 45 秒 `healthCheck()`：还开着的标签用 `attach` 认领，只存在于 `localStorage` 的用 `probe`。它的作用从「及时发现被回收」变成「宿主重启过后别让死 id 继续可用」。
- `markGone()`／`gone` 分支保留。这不再是常规路径，而是宿主被重启、会话确实没了之后的兜底提示。

### 升级后你会看到

- 侧聊挂着不动、主聊切来切去、收起侧栏、断网、休眠、刷新页面，**都不会结束**。
- 想让一段侧聊结束，只有关掉标签这一种方式（有内容时会弹确认）。
- 宿主进程重启后，内存态侧聊仍然会没（这是设计决定的，见下），标签会在 45 秒内自己变成「已结束 + 新建侧聊」，而不是弹 `session/not-found`。

### 需要知道的代价

侧聊是纯内存态，不落盘、不进会话历史。所以它只有进程寿命：**宿主不重启，它就一直在；宿主一重启，谁都救不回来。** 真要做到跨重启存活，得给侧聊申请持久化句柄（传 `stored`），那会重新产生 JSONL 和会话列表记录，跟「临时侧聊、不写日志」的定位冲突，这版没做。

### 兼容性

- 与 2.1.3 相同：`engines.dsh` `>=0.2.2-rc.1 <0.3.0-0`，Node.js `>=22.19.0`。
- `index.js` 有改动，升级后**必须重启 DSH**；只改 `client.js` 的话刷新页面即可。

## 2.1.3 — 让「已结束」的侧聊自己认出来

2.1.2 已经能把 `session/not-found` 当成结束处理了，但只在 `attach`／`probe`／`close`／`release` 这几条路上生效。**发消息这条路没管**：标签还挂着（`keepMounted`），资源 `open()` 早就成功过，于是 `SideChatTab` 的三个分支全进不去，输入框照样能打字。等你敲完一整句话发出去，Host 那边会话早没了，横幅又弹出来：

```
session "side-chat-xxxxxxxx-..." not found (session/not-found)
```

### 为什么会漏

- 判定只覆盖了连接类 RPC，没覆盖 prompt。
- 死掉的会话在客户端没有「已死」这个状态，标签只知道自己挂过内容，就一直渲染。
- `hold` 长连接没有心跳，浏览器挂起的 `fetch` 感知不到对端断开（休眠、网络中断后 Host 侧 `close` → 60 秒后回收）。客户端既不知道、也不重连，标签一直「自认为活着」，直到你发消息才炸。

### 改了什么

**Client（`client.js`）**

- 新增 `gone: true` 标记，只由 Host 的答复设置。`SideChatTab` 多一个分支：只要有 `gone`，立刻整个标签换成「已结束 + 新建侧聊」，**优先于仍然挂着的旧内容**，输入框不再可用。
- `verifyRecords()` 换成 `healthCheck()`：
  - 有标签在渲染的（`tabId` 已写入）用 `attach` 认领，刷新 holder、取消排队中的回收——它确实还开着，续命是对的；
  - 只存在于 `localStorage`、没有标签的记录用 `probe`，不登记 holder，没人看的侧聊不该被永久续命。
- 新增 `startHealthCheck()`／`stopHealthCheck()`，每 **45 秒**跑一次，启动时立刻跑一次。死会话最多 45 秒就会被自己发现，而不是等你发消息。
- `expireAll()` 也打 `gone`，重连彻底失败时同样退化成「已结束」。

### 升级后你会看到

- 侧聊被回收后，标签自己在 45 秒内变成「已结束 + 新建侧聊」，不会再弹 `session/not-found`。
- 后台标签（切走了但还开着）也照常保活，不会被误判成死会话。

### 兼容性

- 与 2.1.2 相同：`engines.dsh` `>=0.2.2-rc.1 <0.3.0-0`，Node.js `>=22.19.0`。

## 2.1.2 — 修复侧聊「session not found」报错

2.1.1 修好了「突然消失」，但留下一个尾巴：标签能活过来了，Host 侧的侧聊会话却还是内存态，被回收之后标签仍以为自己活着。于是你再往里发消息，顶部就弹一条：

```
session "side-chat-xxxxxxxx-..." not found (session/not-found)
```

### 为什么报这个

- 侧聊 Agent 不落盘（`runtime.js` 用 `prepare` 替 `create`，`initializeAgent` 不传 `stored`），`dispose()` 之后这个 id 在 Host 里就是彻底不存在。
- 2.1.1 加的 `restoreStored()` 只是把 `localStorage` 里的记录放回 `records`，**没有回问 Host 还活不活着**。
- 资源 `open()` 的 `attach` 失败时只把 `side-chat/expired` 当成结束，`session/not-found` 不在名单里，记录不被标过期，标签继续渲染，`SideChatTab` 的三分支也就进不了「已结束 + 新建」那一支。
- 结果：裸错误被客户端拼成 `message (code)` 弹成横幅，而不是老老实实告诉你「这段侧聊结束了」。

### 改了什么

**Client（`client.js`）**

- 新增 `isGone(error)`：`side-chat/expired` 与 `session/not-found` 视为同一种「已经没了」。
- 新增 `markGone(childId)`：标成 `closed + expired` 并清掉旧错误，标签退化成「已结束 + 新建侧聊」。
- 新增 `verifyRecords()`：启动后对所有未关闭的记录并发 `probe` 一次，认不出来的自动摘除，不再复活幽灵标签。
- `attach` 失败、`finishClose`、`release` 三处判断统一走 `isGone()`，不再各写各的。
- `startSideChat` 失败清理补 `.catch(() => {})` 与 `persist()`，避免清理失败把错误再抛一层。

**Host（`index.js`）**

- 新增只读端点 `probe`：只回答「还活着吗」，**不**登记 holder、**不**打断 60 秒回收计时——探活不该给一条没人看的侧聊续命。

### 升级后你会看到

- 会话已被回收的旧标签会显示「已结束」和新建按钮，而不是弹一条 `session/not-found`。
- 刷新后指向死会话的标签会被自动清掉，不会点了就报错。

### 兼容性

- 与 2.1.1 相同：`engines.dsh` `>=0.2.2-rc.1 <0.3.0-0`，Node.js `>=22.19.0`。

## 2.1.1 — 修复侧聊「突然消失」

这一版专门修一个很烦的毛病：侧聊开着开着，标签还在，内容没了，只剩一个「新建侧聊」按钮。原因是生命周期设计得太脆，不是偶发渲染 bug。

### 为什么会消失

三条链子叠在一起，任何一条断掉都会让侧聊看起来「蒸发」：

1. **一个窗口只有一条 `hold` 长连接，断了就全量过期。** 旧版 `client.js` 的 `connectLifetime()` 在连接结束时不做任何筛选，遍历所有记录标记 `expired`。切主对话、收起侧栏、全屏切换、刷新页面、HMR 重载，只要那条 HTTP 长连接断一次，该窗口**所有**侧聊一起被判死刑，而且不重连。
2. **宿主没有宽限期，持有者一走就销毁。** `index.js` 的 `hold` 端点在 `res.once('close')` 里把 `clientId` 从 `holders` 删掉，`holders.size === 0` 就立刻 `closeSideChat` → `handle.dispose()`。刷新页面本来只需要几百毫秒，但这个窗口期没有任何容错，超过就真销毁了。
3. **前端记录只活在内存里。** `records` 是个纯 `Map`，而标签布局由宿主按会话持久化到 `localStorage`。刷新之后标签还在、记录没了，于是必然停在「标签存在 + 会话查不到」的半死状态——也就是你截图里那个只有按钮的空标签。

### 改了什么

**Client（`client.js`）**

- 窗口身份改为跨重连稳定：`clientId` 由模块级 `crypto.randomUUID()` 生成一次，重连复用，不再每轮换新身份。
- `connectLifetime()` 重写：断线后按 `400 / 800 / 1600 / 3200 / 6400 / 12800ms` 退避重连，**重试用尽**才 `expireAll()`。中途连回来就 `resetLifetime()` 把计数清零。
- 记录落盘：`persist()` / `readStored()` 把 `{ childId, parentSessionId, index }` 写进 `localStorage`（`sidechat.records.v1`）；启动时 `restoreStored()` 放回 `records`，标签能重新 `attach` 回来。
- 区分「卸载」与「关闭」：`pagehide` / `beforeunload` 置 `unloading = true`，资源 `open()` 的 `finally` 里卸载路径不再 `records.delete` + `release`，避免刷新时把自己清干净。
- 渲染分支修正：过期提示只在「拿不到会话内容」时显示（`value === undefined && record?.expired === true`），不再让一个 `expired` 标记盖掉还活着的对话。
- 卸载清理补全：插件卸载时清 timer、置空 `lifetime`、abort 掉全部 `lifetimeControllers`。

**Host（`index.js`）**

- 新增 `HOLD_GRACE_MS = 60_000` 与 `scheduleReclaim()` / `cancelReclaim()`：最后一个持有者离开后先排队回收，`attach` 成功就取消；宽限期用尽且确实没人回来才 `dispose`。
- `hold` 断连、`release` 归零两处都改成走宽限期，不再立即销毁。
- `closeSideChat()` 开头 `cancelReclaim(binding)`，主动关闭不排队。
- 嵌套守卫：复核后确认原判断（`attached` 的 key 是子会话 id，命中说明父会话本身是侧聊）语义正确，只补了注释说明，未改行为。同一主对话下开多个侧聊是允许的。

**其它**

- README 更新「临时性」与「实现要点」，把新的重连与宽限期行为写清楚。
- 版本号 `2.1.0` → `2.1.1`。

### 升级后你会看到

- 刷新页面、全屏切换、切主对话再回来，侧聊还在。
- 真的关掉标签，仍然立刻释放，不会留后台残留（60 秒宽限期只针对「持有者临时掉线」，主动关闭走 `close` 端点，不等）。
- 只有超过 60 秒完全没回来，才会销毁。

### 兼容性

- `engines.dsh`: `>=0.2.2-rc.1 <0.3.0-0`（不变）。宽限期依赖 `res.once('close')` 与 `webServer.register` 的现有行为，0.2.2 全系可用。
- Node.js `>=22.19.0`。
