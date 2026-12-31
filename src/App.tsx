import { StatusButton, StatusLayer, statusName } from './StatusMenu'
import { row as issueFromGitHub } from './mobileData.ts'
import React, { useState, useEffect, useRef, useCallback, memo } from 'react'
import { SafeAreaView, Window, useWindowDimensions } from '@bake-native/react'
import { applyLiveIssueState, issueTree, type LiveIssueOverlay, type Ticket } from './issues.ts'
import { Icon } from './Icon'
import { Action, Picker, Sidebar, Alert } from './Workspace'
import { Queue } from './Queue'
import { Editor } from './Editor'
import { Markdown } from './Markdown'
import { AppState, Platform } from '@bake-native/core'
import { Welcome } from './Welcome'
import { Settings } from './Settings'
import { HostConnect } from './HostConnect'
import { QrScanner } from './QrScanner'
import { parsePairingUrl, type HostSession, type PairingPayload } from './hostPairing.ts'
import {
  ios,
  auth,
  mobileRequest,
  hostRequest,
  openLink,
  desktopRequest,
  readHostSession,
  clearHostCache,
  disconnectHostSession,
  consumePendingPairUrl,
  pairWithHost,
  HostUnauthorizedError,
} from './mobile'
import { readTimeout } from './readTimeout'
import { normalizeLastView, sameLastView, type LastView } from './lastView.ts'
import './styles.css'

type RowProps = {
  item: Ticket
  select: (item: Ticket) => void
  selected?: boolean
  compact?: boolean
  toggle?: () => void
  expanded?: boolean
  depth?: number
}

const Row = memo(function Row({ item, select, selected, compact, toggle, expanded, depth = 0 }: RowProps) {
  const indent = Math.min(depth, 3) * (compact ? 16 : 24)
  return (
    <view className={'flex-row items-center shrink-0 sectionDivider ' + (selected ? 'bg-selected' : 'repoRow')}
      style={{ paddingLeft: indent }}>
      <view className="w-8 items-center justify-center shrink-0">
        {toggle ? (
          <pressable accessibilityLabel={(expanded ? 'Collapse' : 'Expand') + ' sub-issues of #' + item.number} onPress={toggle}>
            <view className="w-8 h-[38px] items-center justify-center">
              <Icon name={expanded ? 'down' : 'right'} />
            </view>
          </pressable>
        ) : item.parent ? <Icon name="branch" /> : null}
      </view>
      <pressable className="flex-1 min-w-0" onPress={() => select(item)}>
        <view className="flex-row items-center h-[38px] gap-2 pr-2">
          {!compact && (
            <view className="w-5 items-center shrink-0">
              {item.priority ? <text className="text-xs text-muted" numberOfLines={1}>{item.priority}</text> : <Icon name="bars" />}
            </view>
          )}
          <text className="w-12 font-mono text-xs text-muted">#{item.number}</text>
          <Icon name={item.stage} />
          <text className="flex-1 min-w-0 font-medium" numberOfLines={1}>{item.title}</text>
          {!!item.sync && <text className="text-[11px] text-pending">{item.sync}</text>}
          {!!item.children && (
            <view className="flex-row items-center gap-1">
              <Icon name="child" />
              <text className="text-xs text-muted">{item.children}</text>
            </view>
          )}

        </view>
      </pressable>
      <view className="flex-row items-center gap-2 pr-4">
        {!!item.parent && <StatusButton item={item} />}
          {!compact && (
            <>
              <text className="w-20 text-right text-xs text-[#858690]">{item.revision.slice(0, 10)}</text>
              <view className="w-5 items-center justify-center">
                {item.owners.length ? (
                  <text className="rounded-[9px] bg-[#ebeafc] text-[#5652ac] px-[5px] py-0.5 text-[11px]">{item.owners[0][0].toUpperCase()}</text>
                ) : <Icon name="person" />}
              </view>
            </>
          )}
      </view>
    </view>
  )
})

function SubIssues({ item, select }: { item: Ticket & { items: Ticket[] }; select: RowProps['select'] }) {
  const done = item.items.filter(child => child.stage === 'Done').length
  const complete = item.items.length === item.children
  return (
    <view className="mt-2 gap-2">
      <view className="flex-row items-center gap-2 h-6">
        <text className="font-semibold text-heading">Sub-issues</text>
        <text className="flex-1 text-xs text-muted">{item.children}</text>
        {complete && (
          <>
            <view className="w-16 h-1 rounded-md bg-[#e8e9ef]">
              <view className="h-1 rounded-md bg-[#6864ce]" style={{ width: 64 * done / item.children }} />
            </view>
            <text className="text-xs text-muted">{done} of {item.children} done</text>
          </>
        )}
      </view>
      <view className="rounded-xl border border-divider overflow-hidden">
        {item.items.map((child, index) => (
          <view key={child.url} className={'flex-row items-center px-3 gap-2 repoRow ' + (index ? 'sectionDivider' : '')}>
            <pressable className="flex-1 min-w-0" onPress={() => select(child)}>
              <view className="flex-row items-center py-2.5 gap-2.5">
              <Icon name={child.stage} />
              <view className="flex-1 min-w-0 gap-1">
                <text className="font-medium leading-5" numberOfLines={2}>{child.title}</text>
                <view className="flex-row items-center gap-2">
                  <text className="font-mono text-xs text-muted">{child.repo !== item.repo ? child.repo : ''}#{child.number}</text>

                  {!!child.priority && <text className="text-xs text-muted">{child.priority}</text>}
                  {!!child.sync && <text className="text-xs text-pending">{child.sync}</text>}
                </view>
              </view>
              </view>
            </pressable>
            <StatusButton item={child} />
          </view>
        ))}
        {!complete && <text className="px-3 py-2 text-xs text-muted">Showing {item.items.length} of {item.children} sub-issues</text>}
      </view>
    </view>
  )
}

function Branch({item, tree, expanded, toggle, select, current, compact, depth=0}: {
  item: Ticket
  tree: ReturnType<typeof issueTree>
  expanded: Set<string>
  toggle: (url:string)=>void
  select: RowProps['select']
  current?: string
  compact: boolean
  depth?: number
}) {
  const children = tree.children.get(item.url) ?? []
  const open = expanded.has(item.url)
  return (
    <>
      <Row item={item} select={select} compact={compact} selected={current===item.url}
        toggle={children.length || item.children ? ()=>toggle(item.url) : undefined} expanded={open} depth={depth}/>
      {open && children.map(child=>(
        <Branch key={child.url} item={child} tree={tree} expanded={expanded} toggle={toggle}
          select={select} current={current} compact={compact} depth={depth+1}/>
      ))}
      {open && children.length < item.children && (
        <Action on={()=>select(item)}>View all sub-issues in details</Action>
      )}
    </>
  )
}

function Detail({ item, select, close, save, error, readOnly = false }) {
  const b = item.branch
  const {width} = useWindowDimensions()
  return (
    <scroll-view className={ios || width < 1020 ? 'flex-1 min-h-0 min-w-0' : 'detail'}>
      <view className="p-4 gap-3">
        <view className="flex-row items-center gap-2">
          {!!item.stage && <Icon name={item.stage} />}
          <text className="flex-1 min-h-0 min-w-0">
            {item.parent ? '' : (statusName(item) || item.repo) + ' · '}#{item.number}{item.assign ? " · " + item.assign : ""}
          </text>
          {!!item.parent && <StatusButton item={item} />}
          {!!item.url && <Action icon="github" label="Open issue on GitHub" on={() => openLink(item.url)} />}
          <Action icon="close" on={close} />
        </view>
        {!!item.title && <Editor item={item} save={save} readOnly={readOnly} />}
        {!!item.labels?.length && <text>{item.labels.join('  ')}</text>}
        {item.parent && (
          <Action
            on={() =>
              select({
                repo: item.parent.repository.nameWithOwner,
                number: item.parent.number,
                url: item.parent.url,
              })
            }
          >
            ↑ Parent #{item.parent.number}
          </Action>
        )}
        {!!item.children && !!item.items && <SubIssues item={item} select={select} />}
        {!!item.pulls && (
          <>
            <text className="mt-2.5 font-semibold text-heading">Delivery · {item.pullCount} linked PRs</text>
            <text>
              {b?.name} {b?.target.oid.slice(0, 8)}　CI {b?.target.statusCheckRollup?.state || 'unknown'}
            </text>
            {item.pulls.map((p) => (
              <pressable key={p.url} onPress={() => openLink(p.url)}>
                <view className="gap-[5px] rounded-md bg-card p-2">
                  <text>
                    #{p.number} ↗　{p.state} → {p.base}　{p.review || 'No decision'}
                  </text>
                  <text className="text-xs text-muted">
                    CI {p.ci || 'unknown'} · Queue {p.queue ?? '—'} · In {b?.name}{' '}
                    {p.included == null ? 'unknown' : p.included ? 'yes' : 'no'}
                  </text>
                </view>
              </pressable>
            ))}
          </>
        )}
        {!item.items && !error && (
          <view className="h-[90px] items-center justify-center">
            <spinner size={20} color="#777985" accessibilityLabel="Loading issue" />
          </view>
        )}
        {!!item.items && <text className="mt-2.5 font-semibold text-heading">Description</text>}
        {item.body?.length ? <Markdown blocks={item.body} /> : item.items ? (
          <view className="flex-row items-center gap-2">
            <text className="text-muted flex-1">{item.body == null ? 'Description unavailable' : 'No description provided'}</text>
            <Action icon="sync" on={() => select(item, true)}>Reload</Action>
          </view>
        ) : null}
        {!!item.comments?.length && <text className="mt-2.5 font-semibold text-heading">Recent comments</text>}
        {item.comments?.map((c) => (
          <view className="comment" key={c.url}>
            <Markdown blocks={c.body} />
          </view>
        ))}
      </view>
    </scroll-view>
  )
}
function WindowHeader({ title }: { title?: string }) {
  const { width } = useWindowDimensions()
  // Mirror the space BakeNative reserves for the native controls on wide windows.
  const balance = Platform.OS === 'windows' ? 'pl-[138px]' : 'pr-[76px]'
  return (
    <Window.TitleBar className="bg-[#f7f8fa]">
      <Window.TitleBar.Center className={width >= 560 ? balance : ''}>
        <view className="flex-row items-center min-w-0 gap-2 px-3">
          <text className="text-xs font-semibold text-heading">Bakery</text>
          {!!title && (
            <>
              <Icon name="right" />
              <text numberOfLines={1} className="text-xs font-medium text-ink min-w-0 shrink">{title}</text>
            </>
          )}
        </view>
      </Window.TitleBar.Center>
    </Window.TitleBar>
  )
}

export default function App() {
  const [account, change] = useState(null)
  const [hostSession, setHostSession] = useState<HostSession | null>(null)
  const [hostReady, setHostReady] = useState(!ios)
  const [standaloneMode, setStandaloneMode] = useState(false)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [pendingPair, setPendingPair] = useState<{ rawUrl: string; parsed: PairingPayload } | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [deepLinkError, setDeepLinkError] = useState('')
  const [failed, fail] = useState(false)
  const hostSessionRef = useRef<HostSession | null>(null)
  hostSessionRef.current = hostSession

  const checkPendingDeepLink = useCallback(async () => {
    if (!ios) return
    const pending = await consumePendingPairUrl()
    if (!pending) return
    setDeepLinkError('')
    try {
      const parsed = parsePairingUrl(pending)
      setScannerOpen(false)
      setPendingPair({ rawUrl: pending, parsed })
    } catch (error) {
      setDeepLinkError(error instanceof Error ? error.message : 'Invalid Bakery pairing link.')
    }
  }, [])

  useEffect(() => {
    auth('status')
      .then(change)
      .catch(() => fail(true))
    if (ios) {
      readHostSession()
        .then((session) => setHostSession(session))
        .catch(() => {})
        .finally(() => {
          setHostReady(true)
          void checkPendingDeepLink()
        })
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') void checkPendingDeepLink()
      })
      const timer = setInterval(() => {
        if (AppState.currentState !== 'background') void checkPendingDeepLink()
      }, 1000)
      return () => {
        sub.remove()
        clearInterval(timer)
      }
    }
  }, [checkPendingDeepLink])

  async function disconnectHost() {
    const current = hostSessionRef.current
    setHostSession(null)
    await disconnectHostSession(current)
  }

  function handlePaired(session: HostSession) {
    const previous = hostSessionRef.current
    setScannerOpen(false)
    setPendingPair(null)
    setStandaloneMode(false)
    setHostSession(session)
    if (previous && previous.sessionId !== session.sessionId) {
      void clearHostCache(previous)
    }
  }

  async function confirmPendingPair() {
    if (!pendingPair || confirmBusy) return
    setConfirmBusy(true)
    setDeepLinkError('')
    try {
      const session = await pairWithHost(pendingPair.rawUrl, { deviceName: 'iPhone' })
      handlePaired(session)
    } catch (error) {
      setPendingPair(null)
      setDeepLinkError(error instanceof Error ? error.message : 'Could not pair with host.')
    } finally {
      setConfirmBusy(false)
    }
  }

  const pairConfirmModal = ios && pendingPair && (
    <view className="absolute inset-0 bg-[#111216]/60 items-center justify-center p-5">
      <view className="surface bg-white w-full max-w-[360px] p-5 gap-3">
        <view className="flex-row items-center gap-2">
          <Icon name="qr" />
          <text className="text-[16px] font-semibold text-ink flex-1">Connect to Bakery host?</text>
        </view>
        <text className="text-xs text-muted leading-[18px]">
          Confirm you want to sign in as a read-only viewer on{' '}
          {pendingPair.parsed.hostName || 'this Bakery host'}.
        </text>
        <view className="rounded-lg bg-card p-3 gap-1 border border-divider">
          {!!pendingPair.parsed.repo && (
            <text className="text-xs font-medium text-ink">Repo: {pendingPair.parsed.repo}</text>
          )}
          <text className="font-mono text-[11px] text-muted leading-[16px]">
            {pendingPair.parsed.urls.join('\n')}
          </text>
        </view>
        {hostSession && (
          <text className="text-xs text-pending leading-[17px]">
            This will replace your current connection to {hostSession.hostName}.
          </text>
        )}
        <view className="flex-row items-center justify-end gap-2 pt-1">
          <Action outlined on={() => setPendingPair(null)}>
            Cancel
          </Action>
          <Action active on={() => void confirmPendingPair()}>
            {confirmBusy ? 'Connecting…' : 'Connect'}
          </Action>
        </view>
      </view>
    </view>
  )

  if (!account || !hostReady)
    return (
      <SafeAreaView className="phone">
        <text className="notice">{failed ? 'Unlock your device and reopen Bakery.' : 'Opening Bakery…'}</text>
      </SafeAreaView>
    )
  if (!ios && !account.id && account.configured) return <Welcome account={account} change={change} />
  if (ios && !hostSession && !account.id && !standaloneMode) {
    return (
      <view className="flex-1 min-h-0">
        <HostConnect
          onScan={() => setScannerOpen(true)}
          onPaired={handlePaired}
          onStandalone={() => setStandaloneMode(true)}
        />
        <QrScanner open={scannerOpen} onClose={() => setScannerOpen(false)} onPaired={handlePaired} />
        {pairConfirmModal}
        {!!deepLinkError && <Alert message={deepLinkError} dismiss={() => setDeepLinkError('')} />}
      </view>
    )
  }
  return (
    <view className="flex-1 min-h-0">
      <Board
        key={hostSession ? 'host:' + hostSession.sessionId : account.id || 'guest'}
        account={account}
        change={change}
        hostSession={hostSession}
        onHostSessionUpdate={setHostSession}
        onScanQr={() => setScannerOpen(true)}
        onDisconnectHost={disconnectHost}
      />
      {ios && <QrScanner open={scannerOpen} onClose={() => setScannerOpen(false)} onPaired={handlePaired} />}
      {pairConfirmModal}
      {ios && !!deepLinkError && <Alert message={deepLinkError} dismiss={() => setDeepLinkError('')} />}
    </view>
  )
}
function Board({
  account,
  change,
  hostSession,
  onHostSessionUpdate,
  onScanQr,
  onDisconnectHost,
}: {
  account: any
  change: (next: any) => void
  hostSession: HostSession | null
  onHostSessionUpdate: (next: HostSession) => void
  onScanQr: () => void
  onDisconnectHost: () => Promise<void>
}) {
  const isHostMode = ios && Boolean(hostSession)
  const canShowQueue = !ios || isHostMode
  const hostSessionRef = useRef(hostSession)
  hostSessionRef.current = hostSession
  const [hostAuthError, setHostAuthError] = useState('')
  const effectiveAccount = isHostMode ? hostSession?.account ?? {} : account
  const request = useCallback(
    (path: string, body?: object) => {
      if (isHostMode && hostSessionRef.current) {
        return hostRequest(hostSessionRef.current, path, body, {
          onSessionUpdate: onHostSessionUpdate,
        })
      }
      if (ios) return mobileRequest(path, body, account.id)
      const id = account.id || 'public'
      return body
        ? desktopRequest(path, { ...body, account: id })
        : desktopRequest(path + (path.includes('?') ? '&' : '?') + 'account=' + id)
    },
    [account.id, isHostMode, onHostSessionUpdate],
  )
  const [settings, showSettings] = useState(false)
  const [booting, setBooting] = useState(true)
  const [picking, pick] = useState(true)
  const [repos, setRepos] = useState([])
  const [repo, setRepo] = useState('')
  const [input, type] = useState('')
  const [group, filter] = useState('Open')
  const [queueTab, setQueueTab] = useState('Next')
  const restoredRef = useRef(false)
  const savedViewRef = useRef<LastView | null>(null)
  const persistChainRef = useRef(Promise.resolve())
  const [term, edit] = useState('')
  const [submitted, submit] = useState('')
  const [allRows, setRows] = useState<Ticket[]>([])
  const [liveOverlay, setLiveOverlay] = useState<LiveIssueOverlay>({})
  const [statusWriteEnabled, setStatusWriteEnabled] = useState(false)
  const projectedRows = React.useMemo(
    () => applyLiveIssueState(allRows, liveOverlay),
    [allRows, liveOverlay],
  )
  const tree = React.useMemo(() => issueTree(projectedRows), [projectedRows])
  const rows = group === 'Search' ? projectedRows : tree.roots
  const [expanded, expand] = useState(new Set<string>())
  function toggle(url:string) {
    expand(previous=>{
      const next=new Set(previous)
      if (next.has(url)) next.delete(url)
      else next.add(url)
      return next
    })
  }
  const [item, show] = useState(null)
  const [limit, more] = useState(50)
  const [message, status] = useState('')
  const sequence = useRef(0)
  const [active, setActive] = useState<number | null>(null)
  const pending = active === sequence.current
  const syncing = useRef<number | null>(null)
  const refreshNow = useRef(null)
  const sync = useCallback(async (url) => {
    const id = sequence.current
    syncing.current = id
    setActive(id)
    try {
      return await readTimeout(request(url))
    } finally {
      if (syncing.current === id) {
        syncing.current = null
        setActive(null)
      }
    }
  }, [request])
  const load = useCallback(async (path, done, force = false) => {
    const id = ++sequence.current
    status('')
    const url = path + (path.includes('?') ? '&' : '?') + 'mode='
    let cached
    try {
      cached = await sync(url + 'cache')
      if (id !== sequence.current) return
      if (cached) done(cached.data, cached.initial, cached.liveOverlay, cached.statusWrite)
      if (id !== sequence.current) return
      if (cached && !force && Date.now() - cached.synced < 60000) return
      const next = await sync(url + 'refresh')
      if (id !== sequence.current) return
      status('')
      setHostAuthError('')
      done(next.data, next.initial, next.liveOverlay, next.statusWrite)
    } catch (e) {
      if (id !== sequence.current) return
      if (e instanceof HostUnauthorizedError) {
        setHostAuthError(e.message)
        return
      }
      status((cached ? 'Showing saved data · ' : '') + e.message)
    }
  }, [sync])
  function openQueue(nextRepo: string, nextTab = 'Next') {
    const bootSeq = ++sequence.current
    status('')
    show(null)
    submit('')
    setRepo(nextRepo)
    pick(false)
    filter('Queue')
    setQueueTab(nextTab)
    setRows([])
    setLiveOverlay({})
    setStatusWriteEnabled(false)
    request('search?tree=1&mode=cache&repo=' + encodeURIComponent(nextRepo))
      .then((cached) => {
        if (bootSeq !== sequence.current) return
        if (cached?.data) {
          setRows(cached.data)
          if (cached.liveOverlay) setLiveOverlay(cached.liveOverlay)
          if (typeof cached.statusWrite === 'boolean') setStatusWriteEnabled(cached.statusWrite)
          return
        }
        request('search?tree=1&mode=refresh&repo=' + encodeURIComponent(nextRepo))
          .then((fresh) => {
            if (bootSeq === sequence.current && fresh?.data) {
              setRows(fresh.data)
              if (fresh.liveOverlay) setLiveOverlay(fresh.liveOverlay)
              if (typeof fresh.statusWrite === 'boolean') setStatusWriteEnabled(fresh.statusWrite)
            }
          })
          .catch(() => {})
      })
      .catch(() => {})
  }
  function list(next, tab, q = '') {
    submit(q)
    pick(!next)
    setRepo(next)
    filter(tab)
    show(null)
    more(50)
    setRows([])
    setLiveOverlay({})
    setStatusWriteEnabled(false)
    if (!next)
      return load('repos', (data, initial) => {
        setRepos(data)
        if (initial) {
          if (isHostMode) openQueue(initial, 'Next')
          else list(initial, 'Open')
        } else if (isHostMode && Array.isArray(data) && data.length === 1) {
          openQueue(data[0], 'Next')
        }
      })
    load(
      'search?tree=1&repo=' + encodeURIComponent(next) + (q ? '&query=' + encodeURIComponent(q) : ''),
      (data, _initial, overlay, statusWrite) => {
        setRows(data)
        if (overlay) setLiveOverlay(overlay)
        if (typeof statusWrite === 'boolean') setStatusWriteEnabled(statusWrite)
        if (ios && !isHostMode && !account.id) setRepos((old) => [next, ...old.filter((r) => r !== next)])
      },
    )
  }
  useEffect(() => {
    let cancelled = false
    async function boot() {
      let initial = ''
      let view: LastView | null = null
      try {
        const saved = await request('last-view')
        if (cancelled) return
        initial = typeof saved?.initial === 'string' ? saved.initial.trim() : ''
        view = normalizeLastView(saved?.view, canShowQueue)
      } catch {
        // Fall back to the repository picker if saved view cannot be read.
      }
      if (cancelled) return
      restoredRef.current = true
      setBooting(false)
      if (initial) {
        if (isHostMode) openQueue(initial, view?.repo === initial ? view.queueTab : 'Next')
        else list(initial, 'Open')
        return
      }
      if (view) {
        savedViewRef.current = view
        if (view.group === 'Queue' && canShowQueue) {
          openQueue(view.repo, view.queueTab)
          return
        }
        setQueueTab(view.queueTab)
        list(view.repo, view.group)
        return
      }
      list('', 'Open')
    }
    boot()
    return () => {
      cancelled = true
    }
  }, [])
  useEffect(() => {
    if (!restoredRef.current || picking || settings || !repo || group === 'Search') return
    const next = normalizeLastView({ repo, group, queueTab }, canShowQueue)
    if (!next || sameLastView(savedViewRef.current, next)) return
    savedViewRef.current = next
    persistChainRef.current = persistChainRef.current
      .then(() => request('last-view', next))
      .catch(() => {
        if (sameLastView(savedViewRef.current, next)) savedViewRef.current = null
      })
  }, [repo, group, queueTab, picking, settings, request, canShowQueue])
  useEffect(() => {
    if (!repo || picking || settings || group === 'Queue') return
    let running = false,
      closed = false
    async function refresh() {
      if (running || closed || syncing.current === sequence.current || AppState.currentState === 'background') return
      const id = sequence.current
      running = true
      try {
        const result = await sync(
          'search?tree=1&mode=refresh&repo=' + encodeURIComponent(repo) + '&query=' + encodeURIComponent(submitted),
        )
        if (closed || id !== sequence.current) return
        setRows(result.data)
        if (result.liveOverlay) setLiveOverlay(result.liveOverlay)
        if (typeof result.statusWrite === 'boolean') setStatusWriteEnabled(result.statusWrite)
        status('')
        if (item) {
          const detail = await sync(
            'get?mode=refresh&repo=' + encodeURIComponent(item.repo) + '&number=' + item.number,
          )
          if (!closed && id === sequence.current) show(detail.data)
        }
      } catch (e) {
        if (!closed && id === sequence.current) {
          if (e instanceof HostUnauthorizedError) setHostAuthError(e.message)
          else status(e.message)
        }
      } finally {
        running = false
      }
    }
    refreshNow.current = refresh
    let background = AppState.currentState === 'background'
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') background = true
      if (state === 'active' && background) {
        background = false
        refresh()
      }
    })
    const timer = setInterval(refresh, 300000)
    return () => {
      refreshNow.current = null
      closed = true
      subscription.remove()
      clearInterval(timer)
    }
  }, [repo, picking, settings, submitted, item?.url, group])
  const select = useCallback((i, force = false) => {
    show((current) => i.url && current?.url === i.url ? current : i)
    load('get?repo=' + encodeURIComponent(i.repo) + '&number=' + i.number, show, force)
  }, [load])
  async function setIssueStatus(child: Ticket, next) {
    try {
      const result = await request('issue-status', {
        number: child.number, repo: child.repo.toLowerCase(), revision: child.revision,
        previous: child.githubStatus, status: next, parent: child.parent.url,
      })
      const updated = issueFromGitHub(result)
      const replace = i => i.url === child.url ? { ...i, ...updated } : i
      setRows(rows => rows.map(replace))
      show(i => i && replace({ ...i, items: i.items?.map(replace) }))
      refreshNow.current?.()
      const parent = child.parent
      await Promise.all([child, {repo: parent.repository.nameWithOwner, number: parent.number}].map(({repo, number}) =>
        request('get?mode=refresh&repo=' + encodeURIComponent(repo) + '&number=' + number)))
    } catch (error) {
      status('#' + child.number + ' · ' + error.message)
    }
  }
  async function save(i, patch) {
    const id = ++sequence.current
    try {
      const { data } = await request(patch ? 'update' : 'discard', {
        repo: i.repo,
        number: i.number,
        version: i.version || i.revision,
        patch,
      })
      if (id !== sequence.current) return
      show(data)
      status('')
      const cached = await request(
        'search?tree=1&mode=cache&repo=' + encodeURIComponent(repo) + '&query=' + encodeURIComponent(submitted),
      )
      if (id === sequence.current && cached) setRows(cached.data)
    } catch (e) {
      if (id === sequence.current) status(e.message)
    }
  }
  function changeGroup(g) {
    showSettings(false)
    edit('')
    if (g === 'Queue' || g === 'Pull requests') {
      sequence.current++
      status('')
      show(null)
      pick(false)
      filter('Queue')
      setQueueTab(g === 'Queue' ? 'Next' : g)
      return
    }
    if (group === 'Search' || message || picking || group === 'Queue') return list(repo, g)
    sequence.current++
    show(null)
    filter(g)
    more(50)
  }
  const visible = group === 'Search' ? rows : rows.filter((i) => i.group === group)
  const {width} = useWindowDimensions()
  const compact = ios || width < 760
  if (booting) {
    return ios ? (
      <SafeAreaView className="phone" />
    ) : (
      <view className="app flex-col">
        <WindowHeader />
        <view className="flex-1 min-h-0" />
      </view>
    )
  }
  const indicator = pending && compact && (
    <view className="absolute left-[18px] bottom-[18px]">
      <spinner size={16} color="#70727d" accessibilityLabel="Syncing" />
    </view>
  )
  if ((ios || width < 1020) && item && !picking && !settings)
    return (
      <SafeAreaView className="phone">
        <StatusLayer enabled={!!account.id && !isHostMode && statusWriteEnabled} save={setIssueStatus}>
        {!ios && <WindowHeader title={repo + ' #' + item.number} />}
        <Detail
          error={message}
          save={save}
          readOnly={isHostMode}
          key={item.url}
          item={item}
          select={select}
          close={() => {
            sequence.current++
            show(null)
            status('')
          }}
        />
        <Alert message={message} dismiss={()=>status('')} />
        {indicator}
        </StatusLayer>
      </SafeAreaView>
    )
  const workspace = (
    <>
      {!compact && (
        <Sidebar
          repo={repo}
          settings={settings}
          openSettings={() => showSettings(!settings)}
          pick={() => {
            showSettings(false)
            sequence.current++
            type('')
            pick(true)
            load('repos', setRepos, !!account.id)
          }}
          group={settings || picking ? '' : group === 'Queue' && queueTab === 'Pull requests' ? queueTab : group}
          rows={rows}
          sync={pending}
          change={changeGroup}
        />
      )}
      {settings && (
        <Settings
          account={account}
          change={change}
          repo={repo}
          hostSession={hostSession}
          onScanQr={onScanQr}
          onDisconnectHost={async () => {
            showSettings(false)
            await onDisconnectHost()
          }}
          close={() => showSettings(false)}
        />
      )}
      <view className={settings ? 'hidden' : 'flex-1 min-h-0 min-w-0'}>
        {isHostMode && !!hostAuthError && (
          <view className="px-3 py-2.5 bg-[#fff2f1] border-b border-[#f3bfbb] gap-2 shrink-0">
            <text className="text-xs text-danger leading-[17px]">{hostAuthError}</text>
            <view className="flex-row items-center gap-2">
              <Action icon="qr" outlined on={onScanQr}>
                Scan new QR
              </Action>
              <Action outlined on={() => void onDisconnectHost()}>
                Disconnect
              </Action>
            </view>
          </view>
        )}
        {compact && !picking && (
          <>
            <view className="flex-row items-center gap-2 px-2 py-[5px]">
              <Action
                icon="repo"
                on={() => {
                  sequence.current++
                  type('')
                  pick(true)
                  load('repos', setRepos, isHostMode || !!account.id)
                }}
              >
                {repo.includes('/') ? repo.split('/')[1] : repo}
              </Action>
              {isHostMode && hostSession && (
                <pressable accessibilityLabel="Connected Bakery host" onPress={() => showSettings(true)}>
                  <view className="flex-row items-center gap-1.5 px-2 py-1 rounded-md bg-card border border-divider">
                    <view
                      className="statusDot shrink-0"
                      style={{ backgroundColor: hostAuthError ? '#ac2825' : '#218968' }}
                    />
                    <text className="text-[11px] font-medium text-heading max-w-[110px]" numberOfLines={1}>
                      {hostSession.hostName}
                    </text>
                  </view>
                </pressable>
              )}
              <view className="flex-1 min-h-0 min-w-0" />
              <Action icon="settings" label="Open settings" on={()=>showSettings(true)}/>
              {group !== 'Queue' && <Action icon="sync" on={() => refreshNow.current?.()} />}
            </view>
            <view className="flex-row items-center gap-1.5 px-2 py-[5px]">
              {canShowQueue && (
                <Action icon="stack" active={group === 'Queue'} on={() => changeGroup('Queue')}>
                  Queue
                </Action>
              )}
              {['Open', 'Active', 'Closed'].map((g) => (
                <Action key={g} active={group === g} on={() => changeGroup(g)}>
                  {g}
                </Action>
              ))}
               {group!=='Queue' && <text className="text-xs text-muted">{visible.length}</text>}
            </view>
            {group !== 'Queue' && <view className="flex-row items-center gap-2 field mt-[3px] mx-3 mb-[9px]">
              <input
                className="input flex-1 min-h-0 min-w-0"
                placeholder="Search issues"
                value={term}
                onChange={(e) => edit(e.target.value)}
              />
              <Action icon="search" on={() => list(repo, term.trim() ? 'Search' : 'Open', term.trim())} />
            </view>}
          </>
        )}
        {!compact && !picking && group !== 'Queue' && (
          <view className="flex-row items-center gap-2 bar">
            <Icon name="stack" />
            <text className="font-medium">Issues</text>
            <text className="text-xs text-muted"> / </text>
            <text className="flex-1 min-h-0 min-w-0">{group}</text>

            <view className="flex-row items-center gap-2 field search">
              <input
                className="input flex-1 min-h-0 min-w-0"
                placeholder="Search all issues"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') list(repo, term.trim() ? 'Search' : 'Open', term.trim())
                }}
                value={term}
                onChange={(e) => edit(e.target.value)}
              />
              <Action icon="search" on={() => list(repo, term.trim() ? 'Search' : 'Open', term.trim())} />
            </view>
            <Action icon="sync" on={() => refreshNow.current?.()} />
          </view>
        )}
        {picking ? (
          <Picker
            account={isHostMode ? { id: hostSession?.account?.id || 'host' } : account}
            current={repo}
            settings={compact ? () => showSettings(true) : null}
            loading={pending}
            input={input}
            type={type}
            repos={repos}
            open={(r) => (isHostMode ? openQueue(r, 'Next') : list(r, 'Open'))}
            cancel={repo ? () => pick(false) : null}
          />
        ) : (
          <view className="flex-1 min-h-0 min-w-0 flex-row">
            {group === 'Queue' ? (
              <Queue
                visible={!settings && !picking}
                key={repo}
                repo={repo}
                account={effectiveAccount}
                select={select}
                tab={queueTab}
                switchTab={setQueueTab}
                onOverlay={setLiveOverlay}
                request={isHostMode ? request : undefined}
                readOnly={isHostMode}
                onUnauthorized={isHostMode ? setHostAuthError : undefined}
              />
            ) :
            <scroll-view key={group + repo} className="flex-1 min-h-0 min-w-0">
              {['In Progress', 'Review', 'Blocked', 'Todo', 'Backlog', 'Draft', 'Done', 'Not planned', 'Duplicate'].map((stage) => {
                const items = visible.filter((i) => i.stage === stage)
                if (!items.length) return null
                return (
                  <view key={stage}>
                    <view className="flex-row items-center gap-2 section" style={{paddingLeft:8}}>
                      <Icon name="down" />
                      <Icon name={stage} />
                      <text className="font-medium">{stage}</text>
                      <text className="text-xs text-muted">{items.length}</text>
                    </view>
                    {items.slice(0, limit).map((i) => group === 'Search' ? (
                      <Row key={i.url} item={i} select={select} compact={compact || !!item} selected={item?.url === i.url}/>
                    ) : (
                      <Branch key={i.url} item={i} select={select} compact={compact || !!item}
                        tree={tree} expanded={expanded} toggle={toggle} current={item?.url}/>
                    ))}
                    {items.length > limit && <Action on={() => more(limit + 50)}>Show more</Action>}
                  </view>
                )
              })}
              {!pending && !message && !visible.length && <text className="notice">No matching issues</text>}
            </scroll-view>}
            {item && (
              <Detail
                error={message}
                key={item.url}
                item={item}
                save={save}
                readOnly={isHostMode}
                select={select}
                close={() => {
                  sequence.current++
                  show(null)
                  status('')
                }}
              />
            )}
          </view>
        )}
      </view>
      {!settings && <Alert message={message} dismiss={()=>status('')} />}
      {indicator}
    </>
  )
  const content = (
    <StatusLayer enabled={!!account.id && !isHostMode && statusWriteEnabled} save={setIssueStatus}>
      {ios ? workspace : (
        <>
          <WindowHeader title={settings ? 'Settings' : picking ? 'Repositories' : repo} />
          <view className="flex-1 min-h-0 flex-row">{workspace}</view>
        </>
      )}
    </StatusLayer>
  )
  return ios ? <SafeAreaView className="phone">{content}</SafeAreaView> : <view className="app flex-col">{content}</view>
}
