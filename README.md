# 侧聊 · Side Chat

在 DeepSeek Harness Web GUI 里开临时侧聊：交互对齐 Codex 桌面版的临时 Side chat——从当前对话分叉出一支独立提问，不打断主聊，不写会话日志，关掉就没了。

> 本项目基于 [Lone-Jade/dsh-side-chat](https://github.com/Lone-Jade/dsh-side-chat)（npm `dsh-sidebar-chat@2.0.2`，MIT）改造，详见 [NOTICE](NOTICE)。当前分支已在 **DSH Desktop 0.3.0-rc.1** 上验证。使用 DSH 0.2.2 时请保留插件 2.1.4。

## 怎么用

- 主聊输入 `/side`，或标题栏“更多操作”菜单里选“新建侧聊”。
- 右侧栏的“新建标签”页也有“新建侧聊”入口。
- 每次新建都是独立侧聊，可同时开多个，标题按“侧聊”“侧聊 2”编号。
- 侧聊用原生输入框，支持模型选择、图片、文件、`@` 引用、原生队列和停止。
- 快捷键：macOS `⌘⌥S`，Windows `Ctrl+Alt+S`。

侧聊继承**创建那一刻**主聊的历史、工作目录、模型、推理等级和权限。继承来的历史只当背景，不出现在侧聊聊天区。之后主聊的新消息不会同步过来，侧聊的答案也不会回传主聊。侧聊里不能再开侧聊。

## 临时性

侧聊只活在内存里：没有持久化写句柄，不产生 JSONL，不进会话列表、搜索结果或归档列表。关掉标签或退出应用就停止并释放，找不回来。收起侧栏、切标签、切主聊、全屏切换、刷新页面都不会丢。

**侧聊只在被关掉时结束**：没有按时间回收的路径。窗口掉线、刷新、休眠、断网、收起侧栏、切主聊，宿主都不会销毁它，只要标签还开着就一直活着。真正结束只有两种：你点关闭（或关掉标签），或者宿主进程重启（内存态，重启即丢）。侧聊记录也会写进浏览器 `localStorage`（只存 `childId`／父会话 id／编号），重载后自动重连并恢复标签。

开着的侧聊每 **45 秒**回宿主认领一次（`attach`），顺带探活；没开标签的记录只 `probe`。这样宿主那边万一真的没了（例如宿主重启过），标签会在一个周期内自己退化成「已结束 + 新建」，而不是等你打完整句话才弹一条 `session ... not found`。

重载恢复的记录只是「上次存在过」：插件启动后立刻探活一次，之后按周期复查，宿主那边确实没了才标成「已结束」，不会再拿一个死 id 去发消息。

有内容时关闭会弹确认，可以勾“不再询问”。后端停干净才关标签，失败会保标签并显示错误，可重试。创建中的标签可取消，取消后不留后台残留。

侧聊默认只做问答和轻量检查。改工作区必须由用户在侧聊里明确要求；禁止创建或操作子智能体，禁止为侧聊建 worktree 或排长期任务。聊天分叉不隔离文件，主聊和侧聊共用同一个工作目录。

## 实现要点

- `runtime.js` 复用 DSH 原生 fork，保留图片、工具调用/结果、有效压缩历史。
- 由宿主的 `connection.rpc.handle` 注册需认证的通道，宿主负责请求校验和断线通知。
- 使用宿主的 `buildForkCreation` 构建快照，交给 `ArraySessionData` 和 `agents.createFromData`，不申请持久化写句柄。空主聊使用空的内存会话。
- 侧聊的导航摘要伪造宿主已有的隐藏标记 `origin: 'subagent'` 并省略 `parentSessionId`；列表、查询、搜索结果排除这些临时 id。真实 Session header 和原生输入路由不变。
- 客户端通过 `retainAgentScope` 和 `retain` 连接临时会话。新版需要显式请求 `facets: { conversation: true }` 才能显示消息。重连时会检查侧聊自身的对话轮次，恢复已有消息。
- 一个浏览器窗口共享一条生命周期长连接（`hold` 端点）；断线时客户端按 `400/800/1600/3200/6400/12800ms` 退避重连，退避用完就固定每 30 秒一直重试，**永不放弃**。窗口掉线不代表侧聊结束。
- 侧聊没有按时间回收的路径：窗口掉线、刷新、休眠都只丢掉持有者，不 `dispose`。只有 `close` 端点（用户点关闭）或宿主进程退出才真正结束。
- 只读端点 `probe` 用于探活：不登记持有者。**开着的标签**每 45 秒用 `attach` 认领一次，没开的只 `probe`。客户端把所有 `session/not-found` 与 `side-chat/expired` 同等处理，统一退化成「已结束 + 新建」，并且这个「已死」标记优先于仍然挂着的旧内容渲染。
- 主聊规则仍由 DSH 加载；`prompts/AGENTS.md` 是插件单独装进侧聊的规则，不改项目规则。

### 依赖的内部接口（升级需重验）

桌面宿主入口的模块解析、`connection.rpc.handle`、`buildForkCreation`、`ArraySessionData`、`agents.createFromData`、`sessionController.listState.summaryFor`、`sessionQuery._corpus.listSessions`、右侧栏 `openTabIn`/`closeIn`/`registerCloseHandler`、`data-chat-turn`。

这些是宿主内部接口，不是公开 API。DSH 升级到大版本后如果侧聊打不开，先查这里。

## 安装

使用 DSH 0.3 时，若插件市场或 Release 仍为 2.1.4，请按第 3 种方式安装当前分支。

### 1. 插件市场（推荐）

装好 `dshmarket` 后打开 **插件** 页 → **插件市场**，搜“侧聊”或 `side-chat`，一键安装。

### 2. 从 GitHub Release 装预构建包

```text
gh release download --repo yeah9right/dsh-side-chat --pattern '*.tgz'
```

然后在插件管理器里指向下载到的 `dsh-side-chat.tgz`。

### 3. 本地开发（link）

把本目录链进 profile 的 `dependencies`，并在 `dsh.profile.bundles` 里列出 `@yeah9right/dsh-side-chat`：

```json
{"dependencies": {"@yeah9right/dsh-side-chat": "link:D:/path/to/dsh-side-chat"}}
```

更新前请先保存需要保留的侧聊内容。停用并重新启用插件会结束已打开的临时侧聊。若宿主仍在运行旧代码，待其他任务完成后重启 DSH。

## 兼容性

- `engines.dsh` 为 `>=0.3.0-rc.1 <0.4.0-0`。已实测的桌面版为 `0.3.0-rc.1`。
- Node.js `>=22.19.0`。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半：侧聊生命周期、`/side-chat` 私有 HTTP 通道、工具守卫 |
| `runtime.js` | 版本适配层：内存态 fork、不落盘发布、历史隐藏 |
| `client.js` | Client 半：右侧栏标签、资源提供者、命令、快捷键、关闭确认 |
| `prompts/AGENTS.md` | 装进侧聊的独立行为规则 |
| `cordis.patch.yml` | bundle 插入声明 |
| `locale/{zh,en}.json` | 插件管理器显示的标题和说明 |

## 许可

MIT。上游版权归 Lone-Jade，本改造版版权归 yeah9right；见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
