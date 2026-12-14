// dsh-device-portal —— Client 面
//
// 面板挂在 main 的 'device-portal' key，侧栏图标挂在 sidebar.panellist 的同名 id。
// 数据走同源 HTTP（/device-portal/api/*），由 Host 面提供并做鉴权。
//
// 设备切换只改变面板拉取数据的来源，本机的会话、工作区、工具链完全不受影响。

window.__ModuleLoader__.load({
  id: 'dsh-device-portal',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-device-portal'
    const PANEL_ID = 'device-portal'
    const API = '/device-portal/api'

    const CSS = `
      .dsp-root {
        display: flex;
        flex-direction: column;
        gap: 10px;
        height: 100%;
        min-height: 0;
        padding: 16px;
        box-sizing: border-box;
        color: var(--dsw-alias-text-primary, inherit);
        font-size: 13px;
      }
      .dsp-head { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
      .dsp-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; }
      .dsp-spacer { flex: 1 1 auto; }
      .dsp-btn {
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.35));
        border-radius: 6px;
        background: var(--dsw-alias-bg-primary, transparent);
        color: inherit; font: inherit; padding: 4px 10px;
        cursor: pointer; line-height: 18px; white-space: nowrap;
      }
      .dsp-btn:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.10)); }
      .dsp-btn[disabled] { opacity: .5; cursor: default; }
      .dsp-btn-primary { border-color: var(--dsw-alias-accent-primary, #3b82f6); color: var(--dsw-alias-accent-primary, #3b82f6); }
      .dsp-btn-mini { padding: 2px 8px; font-size: 12px; line-height: 16px; }
      .dsp-select {
        appearance: none;
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.35));
        border-radius: 6px;
        background: var(--dsw-alias-bg-primary, transparent);
        color: inherit; font: inherit; padding: 4px 26px 4px 8px; cursor: pointer;
        background-image: linear-gradient(45deg, transparent 50%, currentColor 50%),
                          linear-gradient(135deg, currentColor 50%, transparent 50%);
        background-position: right 11px center, right 7px center;
        background-size: 4px 4px, 4px 4px;
        background-repeat: no-repeat;
      }
      .dsp-body {
        flex: 1 1 auto; min-height: 0; overflow: auto;
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.22));
        border-radius: 8px; padding: 8px;
      }
      .dsp-row { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 6px; }
      .dsp-row:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.08)); }
      .dsp-row-name { font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsp-addr { font-size: 12px; opacity: .62; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .dsp-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-text-tertiary, #999); flex: 0 0 auto; }
      .dsp-dot[data-s="online"] { background: #22c55e; }
      .dsp-dot[data-s="offline"] { background: #ef4444; }
      .dsp-empty { margin: 0; padding: 16px 8px; color: var(--dsw-alias-text-secondary, rgba(128,128,128,.9)); line-height: 1.6; }
      .dsp-hint { margin: 6px 0 0; font-size: 12px; color: var(--dsw-alias-text-tertiary, rgba(128,128,128,.75)); line-height: 1.6; }
      .dsp-error { color: #ef4444; font-size: 12px; line-height: 1.5; }
      .dsp-ok { color: #22c55e; font-size: 12px; }
      .dsp-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; flex: 0 0 auto; }
      .dsp-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .dsp-label { font-size: 12px; opacity: .72; }
      .dsp-input {
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.35));
        border-radius: 6px; background: var(--dsw-alias-bg-primary, transparent);
        color: inherit; font: inherit; padding: 5px 8px; min-width: 0;
      }
      .dsp-form-actions { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; }
      .dsp-ws { margin-top: 4px; }
      .dsp-ws-head {
        display: flex; align-items: center; gap: 8px; width: 100%;
        border: 0; background: transparent; color: inherit; font: inherit;
        padding: 6px 8px; border-radius: 6px; cursor: pointer; text-align: left;
      }
      .dsp-ws-head:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.08)); }
      .dsp-caret { width: 12px; opacity: .6; flex: 0 0 auto; font-size: 10px; }
      .dsp-ws-title { font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsp-count { font-size: 11px; opacity: .55; flex: 0 0 auto; }
      .dsp-path { font-size: 11px; opacity: .45; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsp-sessions { padding-left: 22px; }
      .dsp-session {
        display: flex; align-items: center; gap: 8px; width: 100%;
        border: 0; background: transparent; color: inherit; font: inherit;
        padding: 6px 8px; border-radius: 6px; cursor: pointer; text-align: left;
      }
      .dsp-sb { display: flex; flex-direction: column; gap: 8px; padding: 8px 8px 0; min-height: 0; flex: 1 1 auto; }
      .dsp-sb-rail { padding: 8px 0; align-items: center; }
      .dsp-sb-devices { display: flex; gap: 6px; flex-wrap: wrap; }
      .dsp-sb-head { display: flex; align-items: center; gap: 8px; padding: 0 4px; }
      .dsp-sb-title { font-size: 12px; font-weight: 600; opacity: .68; }
      .dsp-sb-body { flex: 1 1 auto; min-height: 0; overflow: auto; display: flex; flex-direction: column; }
      .dsp-sb-ws {
        display: flex; align-items: center; gap: 6px; width: 100%;
        border: 0; background: transparent; color: inherit; font: inherit;
        padding: 5px 6px; border-radius: 6px; cursor: pointer; text-align: left;
      }
      .dsp-sb-ws:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.08)); }
      .dsp-sb-ws-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsp-sb-session {
        display: flex; align-items: center; gap: 8px; width: 100%;
        border: 0; background: transparent; color: inherit; font: inherit;
        padding: 4px 6px 4px 22px; border-radius: 6px; cursor: pointer; text-align: left;
      }
      .dsp-sb-session:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.08)); }
      .dsp-sb-session-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; font-size: 12.5px; opacity: .92; }
      .dsp-sb-session-time { font-size: 11px; opacity: .45; flex: 0 0 auto; }
      .dsp-session:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.08)); }
      .dsp-session-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; }
      .dsp-session-time { font-size: 11px; opacity: .5; flex: 0 0 auto; }
      .dsp-meta { font-size: 11px; opacity: .5; flex: 0 0 auto; white-space: nowrap; }
      .dsp-section {
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.22));
        border-radius: 8px; padding: 10px; margin: 8px 0 10px;
      }
      .dsp-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
      .dsp-section-title { font-size: 12px; font-weight: 600; opacity: .7; }
      .dsp-devices { display: flex; gap: 8px; flex-wrap: wrap; flex: 0 0 auto; }
      .dsp-chip {
        position: relative;
        display: inline-flex; align-items: center; justify-content: center;
        width: 38px; height: 38px;
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.35));
        border-radius: 9px; background: transparent; color: inherit;
        font: inherit; padding: 0; cursor: pointer; line-height: 0;
      }
      .dsp-chip > .dsp-dot {
        position: absolute; top: 4px; right: 4px; width: 6px; height: 6px;
        box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-primary, #191919);
      }
      .dsp-chip:hover { background: var(--dsw-alias-bg-secondary, rgba(128,128,128,.10)); }
      .dsp-chip[data-active] {
        border-color: var(--dsw-alias-accent-primary, #3b82f6);
        color: var(--dsw-alias-accent-primary, #3b82f6);
        background: color-mix(in srgb, var(--dsw-alias-accent-primary, #3b82f6) 10%, transparent);
      }
      .dsp-chip { opacity: .72; }
      .dsp-chip:hover { opacity: 1; }
      .dsp-chip[data-active] { opacity: 1; }
      .dsp-chip-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsp-embed { display: flex; flex-direction: column; gap: 8px; height: 100%; min-height: 0; box-sizing: border-box; }
      .dsp-embed-bar { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
      .dsp-embed-title { font-size: 12px; opacity: .75; }
      .dsp-frame {
        flex: 1 1 auto; min-height: 420px; width: 100%;
        border: 1px solid var(--dsw-alias-border-primary, rgba(128,128,128,.22));
        border-radius: 6px; background: var(--dsw-alias-bg-primary, #fff);
      }
    `

    /**
     * 平台图标：macOS 用苹果标、Windows 用四方块、Linux 用企鹅，认不出就用显示器。
     * 只画轮廓，颜色跟随主题（currentColor）。
     */
    function PlatformIcon(props) {
      const size = (props && props.size) || 20
      const platform = props && props.platform
      const common = {
        viewBox: '0 0 24 24', width: size, height: size,
        'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      }

      if (platform === 'darwin') {
        return h('svg', { ...common, fill: 'currentColor', stroke: 'none' },
          h('path', {
            d: 'M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09l.01-.01z',
          }),
          h('path', { d: 'M12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z' }),
        )
      }

      if (platform === 'win32') {
        return h('svg', { ...common, fill: 'currentColor', stroke: 'none' },
          h('path', { d: 'M3 5.6 10.6 4.55v7.1H3V5.6z' }),
          h('path', { d: 'M11.6 4.4 21 3v8.65h-9.4V4.4z' }),
          h('path', { d: 'M3 12.65h7.6v7.1L3 18.7v-6.05z' }),
          h('path', { d: 'M11.6 12.65H21V21l-9.4-1.3v-7.05z' }),
        )
      }

      if (platform === 'linux') {
        // 简化的企鹅：头 + 身体 + 肚子 + 嘴 + 脚
        return h('svg', { ...common, fill: 'currentColor', stroke: 'none' },
          h('ellipse', { cx: 12, cy: 15.2, rx: 4.9, ry: 5.9 }),
          h('circle', { cx: 12, cy: 6.9, r: 3.2 }),
          h('ellipse', { cx: 12, cy: 16.2, rx: 2.9, ry: 4.1, fill: 'var(--dsw-alias-bg-primary, #fff)', fillOpacity: 0.82 }),
          h('ellipse', { cx: 6.9, cy: 20.6, rx: 2.1, ry: 0.95 }),
          h('ellipse', { cx: 17.1, cy: 20.6, rx: 2.1, ry: 0.95 }),
          h('path', { d: 'M10.8 7.9 12 9.5l1.2-1.6z', fill: '#f59e0b', stroke: 'none' }),
        )
      }

      // 未知平台：通用显示器
      return h('svg', {
        ...common,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('rect', { x: 2.5, y: 4, width: 19, height: 12.5, rx: 2 }),
        h('path', { d: 'M8.5 20.5h7' }),
        h('path', { d: 'M12 16.5v4' }),
      )
    }

    /**
     * 设备芯片：只有平台图标，主机名放 title 里，鼠标悬停才显示。
     * 右上角一个小圆点表示在线状态。
     */
    function DeviceChip(props) {
      const { label, platform, status, active, onClick } = props
      return h('button', {
        type: 'button',
        className: 'dsp-chip',
        'data-active': active === true ? '' : undefined,
        'aria-pressed': active === true,
        'aria-label': label,
        title: label,
        onClick,
      },
        h(PlatformIcon, { size: 20, platform }),
        h('span', { className: 'dsp-dot', 'data-s': status, 'aria-hidden': true }),
      )
    }

    function PortalIcon(props) {
      const size = (props && props.size) || 20
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
        h('rect', { x: 2.5, y: 4.5, width: 19, height: 13, rx: 2 }),
        h('path', { d: 'M8.5 21h7' }),
        h('path', { d: 'M12 17.5V21' }),
        h('circle', { cx: 7, cy: 9.5, r: 1.2, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M10.5 9.5h6.5' }),
        h('path', { d: 'M10.5 12.5h4' }),
      )
    }

    async function callApi(path, options) {
      const response = await fetch(`${API}${path}`, {
        headers: { 'content-type': 'application/json' },
        ...options,
      })
      const text = await response.text()
      let value
      try {
        value = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok) {
        const error = new Error(value.message ?? value.error ?? `HTTP ${response.status}`)
        error.code = value.error
        throw error
      }
      return value
    }

    /** 把 API 的错误码翻成用户能懂的一句话。 */
    function describeError(error, t) {
      if (error?.code === 'pin-invalid') return t('pinInvalid')
      if (error?.code === 'pin-missing') return t('pinMissing')
      const message = String(error?.message ?? error)
      if (/unreachable|ETIMEDOUT|ECONNREFUSED/u.test(message)) return t('unreachable')
      return message
    }

    function relativeTime(timestamp) {
      if (typeof timestamp !== 'number') return ''
      const delta = Date.now() - timestamp
      if (delta < 60_000) return '刚刚'
      if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
      if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
      const days = Math.floor(delta / 86_400_000)
      if (days < 30) return `${days} 天前`
      return new Date(timestamp).toLocaleDateString()
    }

    /** 把会话按工作区分组：以工作区自带的 sessionIds 为准。 */
    function groupSessions(workspaces, sessions) {
      const byId = new Map(sessions.map((session) => [session.sessionId, session]))
      const groups = workspaces.map((workspace) => {
        const rows = (workspace.sessionIds ?? [])
          .map((id) => byId.get(id))
          .filter((row) => row !== undefined)
        return { workspace, sessions: rows }
      })
      const claimed = new Set(groups.flatMap((group) => group.sessions.map((s) => s.sessionId)))
      const orphans = sessions.filter((session) => !claimed.has(session.sessionId))
      if (orphans.length > 0) {
        groups.push({
          workspace: { workspaceId: '__orphan__', title: '未分组', path: '', sessionIds: [] },
          sessions: orphans,
        })
      }
      return groups
    }

    function PortalPanel(props) {
      const t = (props && props.t) || ((key) => key)

      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [current, setCurrent] = React.useState('local')
      const [draft, setDraft] = React.useState({ name: '', host: '', port: '3081', pin: '' })
      const [notice, setNotice] = React.useState('')
      const [expanded, setExpanded] = React.useState({})
      const [probingId, setProbingId] = React.useState('')
      const [remote, setRemote] = React.useState({ loading: false, error: '', workspaces: null, sessions: null })
      const [embed, setEmbed] = React.useState(null)
      const [server, setServer] = React.useState(null)
      const [serverBusy, setServerBusy] = React.useState(false)

      const refresh = React.useCallback(async () => {
        try {
          const value = await callApi('/state')
          setState(value)
          setError('')
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        }
      }, [])

      const loadRemote = React.useCallback(async (deviceId) => {
        setRemote({ loading: true, error: '', workspaces: null, sessions: null })
        try {
          // 一次拿全工作区+会话，服务端已做缓存与并发合并
          const startedAt = Date.now()
          const value = await callApi(`/tree/${encodeURIComponent(deviceId)}`)
          setRemote({
            loading: false,
            error: '',
            workspaces: value.workspaces ?? [],
            sessions: value.sessions ?? [],
          })
          // 遥测：无人值守时用来确认浏览器侧真的加载成功
          void fetch(`${API}/client-log`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              level: 'info',
              message: `panel tree ${deviceId} loaded in ${Date.now() - startedAt}ms: `
                + `${value.workspaces?.length ?? 0} workspaces / ${value.sessions?.length ?? 0} sessions`,
            }),
          }).catch(() => {})
        } catch (err) {
          setRemote({
            loading: false,
            error: String(err && err.message ? err.message : err),
            workspaces: null,
            sessions: null,
          })
        }
      }, [])

const loadServer = React.useCallback(async () => {
        try {
          setServer(await callApi('/server'))
        } catch { /* 旧版本宿主没有这个端点，静默降级 */ }
      }, [])

      const saveServer = async (patch) => {
        setServerBusy(true)
        setError('')
        try {
          const value = await callApi('/server', { method: 'POST', body: JSON.stringify(patch) })
          setServer(value)
        } catch (err) {
          setError(describeError(err, t))
        } finally {
          setServerBusy(false)
        }
      }

      React.useEffect(() => {
        void refresh()
        void loadServer()
        const timer = setInterval(() => { void refresh() }, 10_000)
        return () => clearInterval(timer)
      }, [refresh, loadServer])

      // 预取：后台把在线设备的树先拉一遍，切设备时几乎瞬时
      const onlineIds = (state && state.devices ? state.devices : [])
        .filter((device) => device.status === 'online')
        .map((device) => device.id)
        .join(',')
      React.useEffect(() => {
        if (onlineIds === '') return
        for (const id of onlineIds.split(',')) {
          void callApi(`/tree/${encodeURIComponent(id)}`).catch(() => {})
        }
      }, [onlineIds])


      React.useEffect(() => {
        setEmbed(null)
        if (current === 'local') {
          setRemote({ loading: false, error: '', workspaces: null, sessions: null })
          return
        }
        void loadRemote(current)
      }, [current, loadRemote])

      const devices = (state && state.devices) || []
      const selected = devices.find((item) => item.id === current)

      const submit = async () => {
        setBusy(true)
        setNotice('')
        setError('')
        try {
          const result = await callApi('/devices', {
            method: 'POST',
            body: JSON.stringify({
              name: draft.name,
              host: draft.host,
              port: Number(draft.port || 3081),
              pin: draft.pin,
            }),
          })
          setDraft({ name: '', host: '', port: '3081', pin: '' })
          setNotice(result.updated ? t('deviceUpdated') : t('deviceAdded'))
          await refresh()
        } catch (err) {
          setError(describeError(err, t))
        } finally {
          setBusy(false)
        }
      }

      const remove = async (id) => {
        setBusy(true)
        try {
          await callApi(`/devices/${encodeURIComponent(id)}/remove`, { method: 'POST' })
          if (current === id) setCurrent('local')
          await refresh()
        } catch (err) {
          setError(describeError(err, t))
        } finally {
          setBusy(false)
        }
      }

      const probeNow = async (id) => {
        setProbingId(id)
        setNotice('')
        try {
          const result = await callApi(`/devices/${encodeURIComponent(id)}/probe`, { method: 'POST' })
          await refresh()
          const device = result.device
          setNotice(device
            ? `${device.name}：${device.status === 'online' ? t('statusOnline') : t('statusOffline')}${device.latencyMs !== null && device.latencyMs !== undefined ? ` · ${device.latencyMs}ms` : ''}`
            : t('probeDone'))
        } catch (err) {
          setError(describeError(err, t))
        } finally {
          setProbingId('')
        }
      }

      /** 打开远端完整界面：主面板内嵌，用于直接操作对端的会话。 */
      const openEmbed = React.useCallback(async (deviceId) => {
        setEmbed({ loading: true, error: '', url: '' })
        try {
          const result = await callApi(`/devices/${encodeURIComponent(deviceId)}/embed`)
          setEmbed({ loading: false, error: '', url: result.url })
        } catch (err) {
          setEmbed({ loading: false, error: describeError(err, t), url: '' })
        }
      }, [t])

      const closeEmbed = () => setEmbed(null)


      // 侧栏点了远端会话 → 这里打开内嵌界面
      React.useEffect(() => {
        const unsubscribe = embedRequest.subscribe(() => {
          const request = embedRequest.current
          if (request === null) return
          setCurrent(request.deviceId)
          void openEmbed(request.deviceId)
        })
        return unsubscribe
      }, [openEmbed])

      const toggle = (workspaceId) => {
        setExpanded((previous) => ({ ...previous, [workspaceId]: previous[workspaceId] !== true }))
      }

      // --- 远端树 ---
      let remoteBody
      if (remote.loading) {
        remoteBody = h('p', { className: 'dsp-empty' }, t('loadingRemote'))
      } else if (remote.error !== '') {
        remoteBody = h('div', null,
          h('div', { className: 'dsp-error' }, remote.error),
          h('p', { className: 'dsp-hint' }, t('remoteErrorHint')),
          h('button', {
            className: 'dsp-btn dsp-btn-mini',
            style: { marginTop: 8 },
            onClick: () => { void loadRemote(current) },
          }, t('retry')),
        )
      } else if (remote.workspaces !== null) {
        const groups = groupSessions(remote.workspaces, remote.sessions ?? [])
        remoteBody = groups.length === 0
          ? h('p', { className: 'dsp-empty' }, t('remoteNoWorkspace'))
          : h('div', null, ...groups.map((group) => {
              const isOpen = expanded[group.workspace.workspaceId] === true
              return h('div', { key: group.workspace.workspaceId, className: 'dsp-ws' },
                h('button', { className: 'dsp-ws-head', onClick: () => toggle(group.workspace.workspaceId) },
                  h('span', { className: 'dsp-caret' }, isOpen ? '▾' : '▸'),
                  h('span', { className: 'dsp-ws-title' }, group.workspace.title ?? group.workspace.path ?? ''),
                  h('span', { className: 'dsp-count' }, String(group.sessions.length)),
                  h('span', { className: 'dsp-spacer' }),
                  h('span', { className: 'dsp-path' }, group.workspace.path ?? ''),
                ),
                isOpen
                  ? h('div', { className: 'dsp-sessions' },
                      ...group.sessions.map((session) => h('button', {
                        key: session.sessionId,
                        type: 'button',
                        className: 'dsp-session',
                        title: t('openRemoteHint'),
                        onClick: () => { void openEmbed(current) },
                      },
                        h('span', { className: 'dsp-dot', 'data-s': session.running ? 'online' : '' }),
                        h('span', { className: 'dsp-session-title' }, session.title ?? t('untitledSession')),
                        h('span', { className: 'dsp-session-time' }, relativeTime(session.updatedAt)),
                      )),
                    )
                  : null,
              )
            }))
      } else {
        remoteBody = null
      }

      return h('div', { className: 'dsp-root' },
        h('style', null, CSS),

        h('div', { className: 'dsp-head' },
          h('h2', { className: 'dsp-title' }, t('panelTitle')),
          h('span', { className: 'dsp-spacer' }),
          h('button', {
            className: 'dsp-btn dsp-btn-mini',
            disabled: busy || remote.loading,
            onClick: () => {
              if (current === 'local') void refresh()
              else void loadRemote(current)
            },
          }, t('refresh')),
        ),

        h('div', { className: 'dsp-devices', role: 'group', 'aria-label': t('deviceSelectorLabel') },
          h(DeviceChip, {
            label: (state && state.local && state.local.hostname) || t('localDevice'),
            platform: (state && state.local && state.local.platform) || 'darwin',
            status: 'online',
            active: current === 'local',
            onClick: () => setCurrent('local'),
          }),
          ...devices.map((device) => h(DeviceChip, {
            key: device.id,
            label: device.name,
            platform: device.platform ?? null,
            status: device.status,
            active: current === device.id,
            onClick: () => setCurrent(device.id),
          })),
        ),

        error !== '' ? h('div', { className: 'dsp-error' }, error) : null,
        notice !== '' ? h('div', { className: 'dsp-ok' }, notice) : null,

        h('div', { className: 'dsp-body' },
          embed !== null
            ? h('div', { className: 'dsp-embed' },
                h('div', { className: 'dsp-embed-bar' },
                  h('button', { className: 'dsp-btn dsp-btn-mini', onClick: closeEmbed }, t('back')),
                  h('span', { className: 'dsp-embed-title' }, t('remoteUiTitle')),
                  h('span', { className: 'dsp-spacer' }),
                  h('span', { className: 'dsp-meta' }, selected ? `${selected.host}:${selected.port}` : ''),
                ),
                embed.loading
                  ? h('p', { className: 'dsp-empty' }, t('loadingRemote'))
                  : embed.error !== ''
                    ? h('div', { className: 'dsp-embed-bar' },
                        h('span', { className: 'dsp-error' }, embed.error),
                        h('button', { className: 'dsp-btn dsp-btn-mini', onClick: () => { void openEmbed(current) } }, t('retry')),
                      )
                    : h('iframe', {
                        className: 'dsp-frame',
                        src: embed.url,
                        title: t('remoteUiTitle'),
                        allow: 'clipboard-write',
                      }),
              )
            : current === 'local'
            ? h('div', null,
                h('div', { className: 'dsp-row' },
                  h(PlatformIcon, { size: 18, platform: (state && state.local && state.local.platform) || 'darwin' }),
                  h('span', { className: 'dsp-row-name' }, (state && state.local && state.local.hostname) || t('localDevice')),
                  h('span', { className: 'dsp-spacer' }),
                  h('span', { className: 'dsp-addr' }, t('statusLocal')),
                ),

                // ── 被控端配置 ──
                server === null
                  ? null
                  : h('div', { className: 'dsp-section' },
                      h('div', { className: 'dsp-section-head' },
                        h('span', { className: 'dsp-section-title' }, t('serverTitle')),
                        h('span', { className: 'dsp-spacer' }),
                        h('button', {
                          className: 'dsp-btn dsp-btn-mini' + (server.enabled ? '' : ' dsp-btn-primary'),
                          disabled: serverBusy,
                          onClick: () => { void saveServer({ enabled: !server.enabled }) },
                        }, server.enabled ? t('serverDisable') : t('serverEnable')),
                      ),
                      server.enabled
                        ? h('div', null,
                            h('div', { className: 'dsp-row' },
                              h('span', { className: 'dsp-dot', 'data-s': server.running ? 'online' : 'offline' }),
                              h('span', { className: 'dsp-addr' },
                                server.running
                                  ? `${server.host}:${server.actualPort}`
                                  : t('serverNotRunning')),
                            ),
                            h('div', { className: 'dsp-form', style: { marginTop: 8 } },
                              h('label', { className: 'dsp-field' },
                                h('span', { className: 'dsp-label' }, t('serverHost')),
                                h('input', {
                                  className: 'dsp-input', value: server.host ?? '',
                                  onChange: (event) => setServer({ ...server, host: event.target.value }),
                                  onBlur: () => { void saveServer({ host: server.host }) },
                                }),
                              ),
                              h('label', { className: 'dsp-field' },
                                h('span', { className: 'dsp-label' }, t('serverPortMode')),
                                h('select', {
                                  className: 'dsp-select',
                                  value: server.portMode,
                                  onChange: (event) => {
                                    const portMode = event.target.value
                                    setServer({ ...server, portMode })
                                    void saveServer({ portMode })
                                  },
                                },
                                  h('option', { value: 'random' }, t('portRandom')),
                                  h('option', { value: 'fixed' }, t('portFixed')),
                                ),
                              ),
                              server.portMode === 'fixed'
                                ? h('label', { className: 'dsp-field' },
                                    h('span', { className: 'dsp-label' }, t('fieldPort')),
                                    h('input', {
                                      className: 'dsp-input', value: String(server.port ?? ''),
                                      inputMode: 'numeric',
                                      onChange: (event) => setServer({ ...server, port: event.target.value }),
                                      onBlur: () => { void saveServer({ port: Number(server.port) }) },
                                    }),
                                  )
                                : null,
                              h('label', { className: 'dsp-field' },
                                h('span', { className: 'dsp-label' }, t('serverPassword')),
                                h('input', {
                                  className: 'dsp-input', value: server.password ?? '', readOnly: true,
                                }),
                              ),
                              h('div', { className: 'dsp-form-actions' },
                                h('button', {
                                  className: 'dsp-btn dsp-btn-mini',
                                  disabled: serverBusy,
                                  onClick: () => { void saveServer({ regeneratePassword: true }) },
                                }, t('regenerate')),
                                h('button', {
                                  className: 'dsp-btn dsp-btn-mini',
                                  disabled: serverBusy || server.url === '',
                                  onClick: () => {
                                    void navigator.clipboard?.writeText(server.url ?? '')
                                    setNotice(t('copied'))
                                  },
                                }, t('copyLink')),
                              ),
                            ),
                            server.url !== ''
                              ? h('p', { className: 'dsp-hint' }, `${t('connectString')} ${server.url}`)
                              : null,
                          )
                        : h('p', { className: 'dsp-hint' }, t('serverOffHint')),
                    ),
                devices.length === 0
                  ? h('p', { className: 'dsp-empty' }, t('panelEmpty'))
                  : h('p', { className: 'dsp-hint' }, t('panelHint')),
                ...devices.map((device) => h('div', { key: device.id, className: 'dsp-row' },
                  h('span', { className: 'dsp-dot', 'data-s': device.status }),
                  h('span', { className: 'dsp-row-name' }, device.name),
                  h('span', { className: 'dsp-addr' }, `${device.host}:${device.port}`),
                  device.status === 'online' && device.latencyMs !== null && device.latencyMs !== undefined
                    ? h('span', { className: 'dsp-meta' }, `${device.latencyMs}ms`)
                    : null,
                  device.checkedAt
                    ? h('span', { className: 'dsp-meta' }, relativeTime(device.checkedAt))
                    : null,
                  h('span', { className: 'dsp-spacer' }),
                  h('button', {
                    className: 'dsp-btn dsp-btn-mini',
                    disabled: busy || probingId === device.id,
                    onClick: () => { void probeNow(device.id) },
                  }, probingId === device.id ? t('probing') : t('probe')),
                  h('button', {
                    className: 'dsp-btn dsp-btn-mini',
                    disabled: busy || probingId === device.id,
                    onClick: () => { void remove(device.id) },
                  }, t('remove')),
                )),
              )
            : h('div', null,
                h('div', { className: 'dsp-row' },
                  h('span', { className: 'dsp-dot', 'data-s': selected ? selected.status : 'unknown' }),
                  h('span', { className: 'dsp-row-name' }, selected ? selected.name : current),
                  h('span', { className: 'dsp-spacer' }),
                  h('span', { className: 'dsp-addr' }, selected ? `${selected.host}:${selected.port}` : ''),
                ),
                remoteBody,
              ),
        ),

        current === 'local'
          ? h('div', { className: 'dsp-form' },
              h('label', { className: 'dsp-field' },
                h('span', { className: 'dsp-label' }, t('fieldName')),
                h('input', {
                  className: 'dsp-input', value: draft.name, placeholder: t('fieldNamePlaceholder'),
                  onChange: (event) => setDraft({ ...draft, name: event.target.value }),
                }),
              ),
              h('label', { className: 'dsp-field' },
                h('span', { className: 'dsp-label' }, t('fieldHost')),
                h('input', {
                  className: 'dsp-input', value: draft.host, placeholder: '172.16.200.10',
                  onChange: (event) => setDraft({ ...draft, host: event.target.value }),
                }),
              ),
              h('label', { className: 'dsp-field' },
                h('span', { className: 'dsp-label' }, t('fieldPort')),
                h('input', {
                  className: 'dsp-input', value: draft.port, placeholder: '3081', inputMode: 'numeric',
                  onChange: (event) => setDraft({ ...draft, port: event.target.value }),
                }),
              ),
              h('label', { className: 'dsp-field' },
                h('span', { className: 'dsp-label' }, t('fieldPin')),
                h('input', {
                  className: 'dsp-input', value: draft.pin, type: 'password', placeholder: t('fieldPinPlaceholder'),
                  onChange: (event) => setDraft({ ...draft, pin: event.target.value }),
                }),
              ),
              h('div', { className: 'dsp-form-actions' },
                h('button', {
                  className: 'dsp-btn dsp-btn-primary',
                  disabled: busy || draft.host.trim() === '',
                  onClick: () => { void submit() },
                }, t('addDevice')),
                draft.pin !== '' ? h('span', { className: 'dsp-hint' }, t('pinStoredLocally')) : null,
              ),
            )
          : h('p', { className: 'dsp-hint' }, t('remoteModeHint')),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.locale.register(NS, {
          zh: {
            meta: {
              title: '远程 DSH',
              description: '在本机 DSH 中浏览并操作同一 overlay 网络上的其他 DSH 设备。',
            },
            title: '远程DSH',
            panelTitle: '远程 DSH',
            deviceSelectorLabel: '选择设备',
            localDevice: '本机',
            statusLocal: '当前',
            statusOnline: '在线',
            statusOffline: '离线',
            statusUnknown: '未检测',
            panelEmpty: '还没有连接其他设备。',
            panelHint: '在下方填写对方设备的地址与访问密码即可添加。',
            loadingRemote: '正在读取远端设备…',
            remoteErrorHint: '检查对方是否在运行、PIN 是否正确。',
            remoteNoWorkspace: '远端还没有任何工作区。',
            remoteModeHint: '这里只改变数据来源，本机的会话与任务不受影响。',
            untitledSession: '(无标题)',
            retry: '重试',
            probing: '检测中…',
            back: '返回',
            serverTitle: '本机（被控端）',
            serverEnable: '开启',
            serverDisable: '关闭',
            serverNotRunning: '未运行',
            serverHost: '监听地址',
            serverPortMode: '端口',
            portRandom: '随机',
            portFixed: '指定',
            serverPassword: '访问密码',
            regenerate: '重新生成密码',
            copyLink: '复制连接串',
            connectString: '把这段发给对方：',
            serverOffHint: '开启后，其他装了这个插件的 DSH 就能连上这台机器。',
            copied: '已复制',
            workspacesTitle: '工作区',
            loadingShort: '读取中…',
            remoteUiTitle: '远端界面',
            openRemoteHint: '在右侧打开远端界面，可直接操作对方的会话',
            probeDone: '检测完成',
            pinInvalid: '访问密码不正确',
            pinMissing: '还没有填写访问密码',
            unreachable: '连不上对方设备',
            fieldName: '名称',
            fieldNamePlaceholder: '可选，默认用地址',
            fieldHost: '地址',
            fieldPort: '端口',
            fieldPin: '访问密码',
            fieldPinPlaceholder: '对方 pocket 的 PIN',
            addDevice: '添加设备',
            pinStoredLocally: '密码只保存在本机',
            deviceAdded: '已添加',
            deviceUpdated: '已更新',
            refresh: '刷新',
            probe: '检测',
            remove: '移除',
          },
          en: {
            meta: {
              title: 'Remote DSH',
              description: 'Browse and operate other DSH devices on the same overlay network.',
            },
            title: 'Remote DSH',
            panelTitle: 'Remote DSH',
            deviceSelectorLabel: 'Select device',
            localDevice: 'This machine',
            statusLocal: 'Current',
            statusOnline: 'Online',
            statusOffline: 'Offline',
            statusUnknown: 'Not checked',
            panelEmpty: 'No other devices connected yet.',
            panelHint: 'Fill in the remote address and access PIN below to add one.',
            loadingRemote: 'Reading the remote device…',
            remoteErrorHint: 'Check that the other machine is running and the PIN is correct.',
            remoteNoWorkspace: 'The remote device has no workspaces yet.',
            remoteModeHint: 'Only the data source changes; this machine\'s sessions keep running.',
            untitledSession: '(untitled)',
            retry: 'Retry',
            probing: 'Checking…',
            back: 'Back',
            serverTitle: 'This machine (server)',
            serverEnable: 'Enable',
            serverDisable: 'Disable',
            serverNotRunning: 'Not running',
            serverHost: 'Listen address',
            serverPortMode: 'Port',
            portRandom: 'Random',
            portFixed: 'Fixed',
            serverPassword: 'Access password',
            regenerate: 'New password',
            copyLink: 'Copy link',
            connectString: 'Send this to the other machine: ',
            serverOffHint: 'Enable to let other DSH instances with this plugin connect here.',
            copied: 'Copied',
            workspacesTitle: 'Workspaces',
            loadingShort: 'Loading…',
            remoteUiTitle: 'Remote UI',
            openRemoteHint: 'Open the remote UI on the right to work with its sessions',
            probeDone: 'Checked',
            pinInvalid: 'The access PIN is wrong',
            pinMissing: 'No access PIN saved',
            unreachable: 'Cannot reach the device',
            fieldName: 'Name',
            fieldNamePlaceholder: 'Optional, defaults to the address',
            fieldHost: 'Address',
            fieldPort: 'Port',
            fieldPin: 'Access PIN',
            fieldPinPlaceholder: "The other machine's pocket PIN",
            addDevice: 'Add device',
            pinStoredLocally: 'PIN is stored locally only',
            deviceAdded: 'Added',
            deviceUpdated: 'Updated',
            refresh: 'Refresh',
            probe: 'Check',
            remove: 'Remove',
          },
        })

        const t = ctx.locale.bind(NS)

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 3,
          label: () => t('title'),
          locale: NS,
        }, PortalIcon)), 'dsh-device-portal: sidebar icon')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ t }),
        }, PortalPanel)), 'dsh-device-portal: main panel')

        // 替换原生工作区浏览器：一行设备图标 + 按设备切换的工作区/会话列表
        // 原生工作区浏览器保持不动（曾尝试替换，因会话点击失效已回退）
      },
    }
  },
})
