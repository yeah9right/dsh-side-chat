window.__ModuleLoader__.load({
  id: '@yeah9right/dsh-side-chat',
  factory(require) {
    const React = require('react');
    const { Button, Modal } = require('@deepseek-ai/dsh-client-ui-primitives');
    const h = React.createElement;
    const NS = 'sidechat';
    const TAB_ID = 'dsh-sidebar-chat/chat';
    const NEW_ID = 'dsh-sidebar-chat/new';
    const KIND = 'sidechat';
    const NEW_KIND = 'sidechat-new';
    const PREFIX = 'dsh-resource://sidechat/session/';
    const records = new Map();
    const listeners = new Set();
    const approved = new Set();
    // 窗口级身份跨重连保持不变：hold 断开后重连、重新 attach 都用同一个 clientId，
    // 这样 Host 侧的 holders 能认回同一批侧聊，而不是当成新窗口。
    const clientId = crypto.randomUUID();
    const STORAGE_KEY = 'sidechat.records.v1';
    const RECONNECT_DELAYS = [400, 800, 1600, 3200, 6400, 12800];
    // 每条开着的侧聊定期回 Host 认领一次，兼作保活与探活。
    const LIVENESS_MS = 45_000;
    let livenessTimer;
    const lifetimeControllers = new Set();
    let lifetime;
    let reconnectAttempt = 0;
    let reconnectTimer;
    // 页面卸载和「关掉这条侧聊」都会 abort 资源流，但只有后者该丢记录。
    let unloading = false;
    const zh = {
      title: '侧聊', numbered: '侧聊 {index}', new: '新建侧聊',
      description: '从当前对话创建临时分支，独立提问，不打断主聊',
      empty: '侧聊是临时对话，关闭标签或应用后将消失。',
      loading: '正在创建侧聊…', expired: '这段临时侧聊已结束，无法恢复。',
      retry: '重试', error: '侧聊操作失败：{message}',
      closeTitle: '关闭侧聊？', closeDescription: '这段侧聊将消失，无法找回。正在进行的任务也会停止。',
      close: '关闭侧聊', cancel: '取消', skip: '不再询问', closing: '正在关闭…',
      unread: '有未读回复', running: '正在回复', failed: '操作失败',
    };
    const en = {
      title: 'Side chat', numbered: 'Side chat {index}', new: 'New side chat',
      description: 'Start a temporary fork without interrupting the main chat',
      empty: 'Side chats are temporary and disappear when you close the tab or app.',
      loading: 'Starting side chat…', expired: 'This temporary side chat has expired and cannot be recovered.',
      retry: 'Retry', error: 'Side chat failed: {message}',
      closeTitle: 'Close side chat?', closeDescription: 'This side chat will be gone and cannot be recovered. Running work will stop.',
      close: 'Close side chat', cancel: 'Cancel', skip: 'Don’t ask again', closing: 'Closing…',
      unread: 'Unread response', running: 'Responding', failed: 'Failed',
    };
    let root;
    let t;

    function update(id, patch) {
      const previous = records.get(id);
      if (previous === undefined) {
        return;
      }
      if (Object.keys(patch).every((key) => previous[key] === patch[key])) {
        return;
      }
      records.set(id, { ...previous, ...patch });
      persist();
      for (const listener of listeners) {
        listener();
      }
    }

    function subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function useRecord(id) {
      return React.useSyncExternalStore(subscribe, () => records.get(id));
    }

    function addressOf(childId, parentSessionId) {
      return `${PREFIX}${encodeURIComponent(childId)}?parent=${encodeURIComponent(parentSessionId)}`;
    }

    function parseAddress(value) {
      let url;
      try {
        url = new URL(value);
        const parts = url.pathname.split('/').filter(Boolean);
        const parentSessionId = url.searchParams.get('parent');
        if (url.protocol === 'dsh-resource:' && url.hostname === 'sidechat' && parts.length === 2 && parts[0] === 'session' && parentSessionId) {
          return { childId: decodeURIComponent(parts[1]), parentSessionId };
        }
      } catch (_error) {
        return undefined;
      }
      return undefined;
    }

    async function call(endpoint, payload, signal) {
      const result = await root.connection.rpc.call('/side-chat', endpoint, payload, signal);
      if (!result.ok) {
        throw Object.assign(new Error(result.error.message), { code: result.error.code });
      }
      return result.value;
    }

    /**
     * 会话在 Host 侧已经不存在：被宽限期回收、主动关闭，或 Host 重启后没有记录。
     * 后者的错误码是 `session/not-found`，不带任何 side-chat 前缀。
     */
    function isGone(error) {
      return error?.code === 'side-chat/expired' || error?.code === 'session/not-found';
    }

    /**
     * 确认已死：标成过期并落盘摘除。`gone` 只由 Host 的答复设置，
     * 用来把还挂着的标签直接换成「已结束 + 新建」，堵住往死会话发消息的口子。
     */
    function markGone(childId) {
      const record = records.get(childId);
      if (record === undefined || record.closed === true) {
        return;
      }
      update(childId, { closed: true, expired: true, gone: true, closeState: null, error: null });
    }

    /**
     * 定期回 Host 核对这些侧聊还活不活着，同时兼作保活：
     * 真正有标签在渲染的（`tabId` 已被标签写入）才用 `attach` 认领，刷新 holder、
     * 取消排队回收；只存在于 localStorage 里、没有标签的记录只 `probe`，
     * 不登记 holder —— 没人看的侧聊不该被永久续命。
     * 认不出来的直接摘掉，避免留下点了发消息就报错的幽灵标签。
     */
    async function healthCheck() {
      const pending = [];
      for (const [childId, record] of records) {
        if (record.closed !== true && record.parentSessionId !== undefined) {
          pending.push(childId);
        }
      }
      await Promise.all(pending.map(async (childId) => {
        const record = records.get(childId);
        if (record === undefined) {
          return;
        }
        try {
          if (record.tabId !== undefined) {
            await call('attach', { childId, parentSessionId: record.parentSessionId, clientId });
          } else {
            await call('probe', { childId, parentSessionId: record.parentSessionId });
          }
        } catch (error) {
          if (isGone(error)) {
            markGone(childId);
          }
        }
      }));
    }

    /** 启动一轮周期检查；已有定时器就复用。 */
    function startHealthCheck() {
      if (livenessTimer !== undefined) {
        return;
      }
      livenessTimer = setInterval(() => { void healthCheck(); }, LIVENESS_MS);
    }

    function stopHealthCheck() {
      clearInterval(livenessTimer);
      livenessTimer = undefined;
    }

    function notify(sessionId, error) {
      const context = root.sessions.scope(sessionId);
      if (context === undefined) {
        console.warn('[side-chat] operation failed after its parent view was released', error);
        return;
      }
      context.get('conversation').input.for(context).notify('error', t('error', { message: error.message }));
    }

    function readStored() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw === null) {
          return [];
        }
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_unavailable) {
        return [];
      }
    }

    /** 只存重建标签所需的最小信息，正文和 Agent 都不在浏览器里。 */
    function persist() {
      try {
        const saved = [];
        for (const [childId, record] of records) {
          if (record.closed === true || record.expired === true || record.parentSessionId === undefined) {
            continue;
          }
          saved.push({ childId, parentSessionId: record.parentSessionId, index: record.index ?? 1 });
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
      } catch (_unavailable) {
        // 隐私模式或配额满：退化成纯内存，不影响使用。
      }
    }

    function expireAll(message) {
      for (const id of records.keys()) {
        // 重连彻底失败同样要标 `gone`：Host 那边这一批已经不再有任何存活凭证。
        update(id, { expired: true, gone: true, error: message });
      }
    }

    /**
     * 页面重载后把上次的侧聊记录放回内存，标签由宿主按 session 持久化，
     * 于是标签一打开就能重新 attach 回原来的临时会话，而不是只剩一个空壳。
     */
    function restoreStored() {
      for (const saved of readStored()) {
        if (typeof saved?.childId !== 'string' || typeof saved?.parentSessionId !== 'string' || records.has(saved.childId)) {
          continue;
        }
        const index = Number.isInteger(saved.index) ? saved.index : 1;
        records.set(saved.childId, {
          childId: saved.childId, parentSessionId: saved.parentSessionId, index,
          title: index === 1 ? t('title') : t('numbered', { index }),
          running: false, unread: false, hasContent: false, visible: false, closeState: null, error: null,
        });
      }
    }

    /**
     * 一条 hold 连接代表本窗口的存活。连接结束不再等于侧聊结束：
     * 先按退避重连，重连期间保持记录不变；重连成功则 Host 侧 holders
     * 重新挂上同一 clientId，侧聊照常可用。只有重试用尽才标记过期。
     */
    function connectLifetime() {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const controller = new AbortController();
      lifetimeControllers.add(controller);
      const owner = { controller };
      lifetime = owner;
      const normal = () => {
        if (lifetime !== owner || controller.signal.aborted) {
          return;
        }
        lifetime = undefined;
        lifetimeControllers.delete(controller);
        if (reconnectAttempt >= RECONNECT_DELAYS.length) {
          expireAll(t('expired'));
          return;
        }
        const delay = RECONNECT_DELAYS[reconnectAttempt];
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          if (lifetime === undefined) {
            connectLifetime();
          }
        }, delay);
      };
      void call('hold', { clientId }, controller.signal)
        .then(() => normal())
        .catch((error) => {
          if (controller.signal.aborted) {
            return;
          }
          console.warn('[side-chat] window lifetime disconnected, reconnecting', error);
          normal();
        });
    }

    function resetLifetime() {
      reconnectAttempt = 0;
      if (lifetime === undefined && reconnectTimer === undefined) {
        connectLifetime();
      }
    }

    function openSideChat(parentSessionId) {
      root.sidebarRight.openTabIn(parentSessionId, NEW_KIND);
    }

    async function startSideChat(parentSessionId, openResource, signal) {
      if (lifetime === undefined) {
        connectLifetime();
      }
      const requestId = crypto.randomUUID();
      let childId;
      try {
        const opened = await call('open', { parentSessionId, requestId }, signal);
        signal.throwIfAborted();
        childId = opened.childId;
        records.set(childId, {
          ...opened, parentSessionId, title: opened.index === 1 ? t('title') : t('numbered', { index: opened.index }),
          running: false, unread: false, hasContent: false, visible: false, closeState: null, error: null,
        });
        const address = addressOf(childId, parentSessionId);
        openResource(address, { replaceTab: true });
      } catch (error) {
        if (signal.aborted) {
          await call('cancel-open', { requestId }).catch((cleanupError) => notify(parentSessionId, cleanupError));
          return;
        }
        if (childId !== undefined) {
          await call('close', { childId }).catch(() => {});
          records.delete(childId);
          persist();
        }
        notify(parentSessionId, error);
        throw error;
      }
    }

    function waitForAbort(signal) {
      if (signal.aborted) {
        return Promise.resolve();
      }
      return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    }

    function skipConfirmation() {
      return localStorage.getItem('sidechat.skip-close-confirmation') === 'true';
    }

    async function finishClose(childId, skip) {
      const record = records.get(childId);
      update(childId, { closeState: record.closeState === 'silent-closing' ? 'silent-closing' : 'closing', error: null });
      try {
        await call('close', { childId }).catch((error) => {
          // Absence is a completed close, including expiry during the dialog.
          // Other failures still preserve the tab for cleanup and retry.
          if (!isGone(error)) {
            throw error;
          }
        });
        if (skip) {
          localStorage.setItem('sidechat.skip-close-confirmation', 'true');
        }
        update(childId, { closed: true, expired: true, closeState: null, error: t('expired') });
        approved.add(childId);
        root.sidebarRight.closeIn(record.parentSessionId, record.tabId);
      } catch (error) {
        update(childId, { closeState: 'confirm', error: error.message });
      }
    }

    function beforeClose(_parentId, tab) {
      const parsed = parseAddress(tab.contentId);
      if (parsed === undefined || !records.has(parsed.childId)) {
        return;
      }
      if (approved.delete(parsed.childId)) {
        return;
      }
      const record = records.get(parsed.childId);
      if (record.closed === true) {
        return;
      }
      if (record.closeState === 'closing' || record.closeState === 'silent-closing') {
        throw new Error(t('closing'));
      }
      if (!record.hasContent || skipConfirmation()) {
        update(parsed.childId, { tabId: tab.id, closeState: 'silent-closing' });
        void finishClose(parsed.childId, false);
      } else {
        update(parsed.childId, { tabId: tab.id, closeState: 'confirm' });
      }
      // This is the host's supported cancellation contract. Commit the actual
      // close only after the dialog and backend cleanup have succeeded.
      throw new Error(t('closeTitle'));
    }

    function CloseDialog({ childId, record }) {
      const [skip, setSkip] = React.useState(false);
      const busy = record.closeState === 'closing';
      const cancel = () => {
        if (!busy) {
          update(childId, { closeState: null, error: null });
        }
      };
      return h(Modal, {
        open: true, title: t('closeTitle'), description: t('closeDescription'), closeLabel: t('cancel'), onClose: cancel,
        footer: h(React.Fragment, null,
          h(Button, { variant: 'outline', disabled: busy, onClick: cancel }, t('cancel')),
          h(Button, { variant: 'primary', disabled: busy, onClick: () => { void finishClose(childId, skip); } }, t(busy ? 'closing' : 'close'))),
      },
      record.error === null ? null : h('p', { role: 'alert' }, record.error),
      h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 } },
        h('input', { type: 'checkbox', checked: skip, disabled: busy, onChange: (event) => setSkip(event.target.checked) }), t('skip')));
    }

    function FixedChatView(props) {
      const running = props.useSession((value) => value.running);
      const attempted = props.useSession((value) => value.promptAttempted);
      const childId = props.useSession((value) => value.sessionId);
      const record = useRecord(childId);
      React.useEffect(() => {
        if (record !== undefined) {
          update(childId, {
            running, hasContent: record.hasContent || attempted,
            unread: record.visible ? false : record.unread || (record.running && !running),
          });
        }
      }, [childId, running, attempted, record?.visible]);
      return h(React.Fragment, null,
        !attempted ? h('div', { style: { flex: '1 1 auto', display: 'grid', placeContent: 'center', textAlign: 'center', padding: 24 }, 'data-sidechat-empty': '' },
          h('strong', null, t('title')), h('p', null, t('empty'))) : props.renderSlot('conversation.session', { view: 'chat' }));
    }

    function SideChatConversation(props) {
      const openState = props.useSession((value) => value.openState);
      return props.renderFactorySlot('conversation.content', {
        variant: 'embedded', phase: openState === 'cold' || openState === 'loading' ? 'settling' : 'active', hero: false,
      }, { slots: { views: FixedChatView } });
    }

    const LAYOUT_CSS = '[data-side-chat]{display:flex;flex-direction:column;width:100%;min-width:0;height:100%;min-height:0}'
      + '[data-side-chat] [data-slot="sidechat.conversation"]{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}'
      + '[data-side-chat] [data-conversation-content]{flex:1;min-width:0;min-height:0}';

    function SideChatTab({ useResource, useTabInfo, SessionProvider, renderSlot }) {
      const { tab } = useTabInfo();
      const resource = useResource(tab.contentId);
      const parsed = parseAddress(tab.contentId);
      const record = useRecord(parsed.childId);
      React.useEffect(() => {
        update(parsed.childId, { visible: tab.visible, tabId: tab.id, ...(tab.visible ? { unread: false } : {}) });
      }, [parsed.childId, tab.visible, tab.id]);
      const value = resource.value;
      let content;
      if (resource.status === 'failed') {
        content = h('div', { role: 'alert', style: { padding: 24 } },
          h('p', null, resource.failure.message),
          h(Button, { variant: 'outline', onClick: () => tab.actions.openTab(NEW_KIND, { replaceTab: true }) }, t('new')));
      } else if (record?.gone === true && resource.status !== 'failed') {
        // 已经确认会话没了：哪怕资源还挂着旧内容也换成结束提示，
        // 否则输入框照样能打字，消息发出去才收到 `session/not-found`。
        content = h('div', { role: 'alert', style: { padding: 24 } },
          h('p', null, record.error ?? t('expired')),
          h(Button, { variant: 'outline', onClick: () => tab.actions.openTab(NEW_KIND, { replaceTab: true }) }, t('new')));
      } else if (value === undefined && record?.expired === true) {
        // 只有在拿不到会话内容时才提示过期，避免把还活着的对话误判成已结束。
        content = h('div', { role: 'alert', style: { padding: 24 } },
          h('p', null, record.error ?? t('expired')),
          h(Button, { variant: 'outline', onClick: () => tab.actions.openTab(NEW_KIND, { replaceTab: true }) }, t('new')));
      } else if (value === undefined) {
        content = h('div', { role: 'status', style: { padding: 24 } }, t('loading'));
      } else {
        const selectors = value.inheritedTurns.map((turn) => `[data-side-chat="${value.childId}"] [data-chat-turn="${turn}"]`);
        const css = selectors.length === 0 ? '' : `${selectors.join(',')}{display:none}`;
        content = h(React.Fragment, null, h('style', null, css), h(SessionProvider, { session: value.reference }, renderSlot('sidechat.conversation', {})));
      }
      return h('div', { 'data-side-chat': parsed.childId }, h('style', null, LAYOUT_CSS), content,
        record?.closeState === 'confirm' || record?.closeState === 'closing' ? h(CloseDialog, { childId: parsed.childId, record }) : null);
    }

    function SideChatTitle({ useTabInfo }) {
      const { tab } = useTabInfo();
      const parsed = parseAddress(tab.contentId);
      const record = useRecord(parsed.childId);
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        record?.running ? h('span', { role: 'status', 'aria-label': t('running') }, '◌') : null,
        record?.title ?? t('title'),
        record?.unread ? h('span', { role: 'status', 'aria-label': t('unread'), style: { color: 'var(--dsw-alias-state-business-primary)' } }, '●') : null);
    }

    function NewSideChatTab({ useTabInfo, useSession }) {
      const { tab } = useTabInfo();
      const parentId = useSession((value) => value.sessionId);
      const [error, setError] = React.useState(null);
      const [attempt, setAttempt] = React.useState(0);
      React.useEffect(() => {
        void startSideChat(parentId, tab.actions.openResource, tab.signal).catch((error) => setError(error.message));
      }, [parentId, tab.id, attempt]);
      return h('div', { role: error === null ? 'status' : 'alert', style: { padding: 24 } }, error ?? t('loading'),
        error === null ? null : h(Button, { variant: 'outline', onClick: () => { setError(null); setAttempt(attempt + 1); } }, t('retry')));
    }

    function SideChatIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
        h('rect', { x: 1.5, y: 2, width: 13, height: 12, rx: 2.2 }),
        h('path', { d: 'M9.5 2v12M11.2 6h1.6M12 5.2v1.6' }));
    }

    function registerHeaderMenu(ctx) {
      const name = 'conversation.session.header.utilities';
      let source;
      let remove = () => {};
      const reconcile = () => {
        const next = ctx.slots.entries(name).find((entry) => entry.options.id === 'session-log-download' && (entry.options.priority ?? 0) === 0);
        if (source === next) {
          return;
        }
        remove();
        source = next;
        if (source === undefined) {
          return;
        }
        // Shadow the existing slot cell, preserving its injected controller and
        // native Menu, Button, download dialog, feedback and keyboard behavior.
        // The host menu has no item slot in this DSH release.
        const native = source;
        function SideChatHeaderMenu(props) {
          const tree = native.component(props);
          if (records.has(props.sessionId)) {
            return tree;
          }
          const [menu, ...rest] = React.Children.toArray(tree.props.children);
          const extended = React.cloneElement(menu, {
            items: [{ id: 'sidechat.new', label: t('new'), icon: h(SideChatIcon) }, ...menu.props.items],
            onSelect: (id) => {
              if (id === 'sidechat.new') {
                menu.props.onClose();
                openSideChat(props.sessionId);
              } else {
                menu.props.onSelect(id);
              }
            },
          });
          return React.cloneElement(tree, undefined, extended, ...rest);
        }
        remove = ctx.slots.register({
          name, ...native.options, priority: -1,
          locale: native.locale, inject: native.inject,
          ...(native.store === undefined ? {} : { store: native.store }),
        }, SideChatHeaderMenu);
      };
      const stop = ctx.slots.subscribe(name, reconcile);
      reconcile();
      return () => { stop(); remove(); };
    }

    function registerTab(ctx) {
      ctx.effect(() => ctx.resources.register({
        protocol: 'sidechat',
        async *open(address, options) {
          const parsed = parseAddress(address);
          if (parsed === undefined) {
            throw new Error(`Invalid side chat address: ${address}`);
          }
          let value;
          const holderId = clientId;
          try {
            value = await call('attach', { ...parsed, clientId: holderId });
          } catch (error) {
            // 会话没了（被回收 / Host 重启后不存在）都算结束，落到友好提示，
            // 不要让 `session/not-found` 冒成一条裸报错横幅。
            if (isGone(error)) {
              markGone(parsed.childId);
            }
            yield { ok: false, error: { code: error.code ?? 'side-chat/unavailable', message: error.message, details: {} } };
            return;
          }
          if (!records.has(parsed.childId)) {
            records.set(parsed.childId, { ...parsed, ...value, title: value.index === 1 ? t('title') : t('numbered', { index: value.index }), running: false, unread: false, hasContent: false, visible: false, closeState: null, error: null });
          }
          // Host 认回了这次 attach，说明窗口身份有效：退避计数归零，
          // 同时把记录落盘，下次重载还能找回这条侧聊。
          resetLifetime();
          persist();
          // `attach` authenticated this exact Host identity. Bootstrap its scope
          // directly: temporary Sessions deliberately do not enter the catalog.
          const authority = ctx.sessions.retainAgentScope(parsed.childId);
          let reference;
          try {
            reference = ctx.sessions.retain(parsed.childId, { source: 'sideChat', signal: options.signal });
          } finally {
            authority.release();
          }
          try {
            yield { ok: true, value: { ...parsed, ...value, reference } };
            await waitForAbort(options.signal);
          } finally {
            reference.release();
            if (!unloading) {
              records.delete(parsed.childId);
              persist();
              await call('release', { childId: parsed.childId, clientId: holderId }).catch((error) => {
                if (!isGone(error)) {
                  console.warn('[side-chat] failed to release temporary chat', error);
                }
              });
            }
          }
        },
      }), 'side-chat: transient resources');
      ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => registerHeaderMenu(ctx)), 'side-chat: native header menu');
      ctx.effect(() => root.sidebarRight.registerCloseHandler(KIND, beforeClose), 'side-chat: close contract');
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID, kind: KIND, patterns: [`${PREFIX}**`], priority: 'extension', keepMounted: true,
        canOpen: (address) => parseAddress(address) !== undefined,
        title: (address) => records.get(parseAddress(address).childId)?.title ?? t('title'),
      }), 'side-chat: tab type');
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: NEW_ID, kind: NEW_KIND, priority: 'extension', multiple: true, title: () => t('new'),
        guide: [{ id: 'new', commandId: 'sidechat.new', order: 25, title: () => t('new'), description: () => t('description') }],
      }), 'side-chat: new tab entry');
      for (const [name, key, component, children] of [
        ['sidebar.right.pane.tab', TAB_ID, SideChatTab, { 'sidechat.conversation': { kind: 'single', scope: 'session' } }],
        ['sidebar.right.pane.tab.title', TAB_ID, SideChatTitle],
        ['sidebar.right.pane.tab', NEW_ID, NewSideChatTab],
        ['sidechat.conversation', TAB_ID, SideChatConversation],
      ]) {
        ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, key, ...(children === undefined ? {} : { children }) }, component)), `side-chat: ${name}`);
      }
    }

    return {
      inject: ['sessions', 'slots', 'locale', 'sidebarRight', 'connection'],
      apply(ctx) {
        root = ctx;
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'side-chat: dictionaries');
        t = ctx.locale.bind(NS);
        ctx.effect(() => {
          const markUnloading = () => { unloading = true; };
          window.addEventListener('pagehide', markUnloading);
          window.addEventListener('beforeunload', markUnloading);
          restoreStored();
          connectLifetime();
          // 恢复出来的记录只是「上次存在过」，Host 可能早把它回收了。
          // 立刻查一次，再按 LIVENESS_MS 周期查：开着的标签顺带保活，
          // 死掉的会话会退化成「已结束 + 新建」，不会等到发消息才报错。
          void healthCheck();
          startHealthCheck();
          return () => {
            window.removeEventListener('pagehide', markUnloading);
            window.removeEventListener('beforeunload', markUnloading);
            stopHealthCheck();
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
            lifetime = undefined;
            for (const controller of lifetimeControllers) {
              controller.abort();
            }
            lifetimeControllers.clear();
          };
        }, 'side-chat: window lifetime');
        ctx.inject(['resources', 'sidebarRightTabs'], registerTab);
        ctx.inject(['commandUi'], (scope) => {
          scope.effect(() => scope.get('commandUi').register({
            name: 'side', label: () => t('new'), description: () => t('description'),
            available: (session) => !records.has(session.sessionId),
            ui: { kind: 'action', run: (session) => { openSideChat(session.sessionId); } },
          }), 'side-chat: /side');
        });
        ctx.inject(['shortcuts'], (scope) => {
          scope.effect(() => scope.shortcuts.register({
            id: 'sidechat.new', label: () => t('new'), aliases: ['side chat'],
            defaults: {
              'desktop:macos': { code: 'KeyS', modifiers: ['primary', 'alt'] },
              'desktop:windows': { code: 'KeyS', modifiers: ['primary', 'alt'] },
            },
            regions: ['page', 'editable', 'terminal'], modals: [],
            resolve: () => {
              const parent = root.sidebarRight.mounted.getSnapshot();
              return parent === undefined ? { status: 'blocked', reason: t('description') } : { status: 'handled', run: () => { openSideChat(parent); } };
            },
          }), 'side-chat: shortcut');
        });
      },
    };
  },
});
