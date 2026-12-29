import React, { useState, useEffect, useRef, useCallback, memo } from 'react'
import { SafeAreaView, useWindowDimensions } from '@bake-native/react'
import { issueTree, type Ticket } from './issues.ts'
import { Icon } from './Icon'
import { Action, Picker, Sidebar, Alert } from './Workspace'
import { Queue } from './Queue'
import { Editor } from './Editor'
import { Markdown } from './Markdown'
import { AppState } from '@bake-native/core'
import { Welcome } from './Welcome'
import { Settings } from './Settings'
import { ios, auth, mobileRequest, openLink, desktopRequest } from './mobile'
import { readTimeout } from './readTimeout'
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
  return (
    <view className={'flex-row items-center shrink-0 sectionDivider ' + (selected ? 'bg-selected' : depth ? 'bg-card' : '')}
      style={{ paddingLeft: depth ? Math.min(depth, 3) * 20 + (compact ? 0 : 24) : 0 }}>
      {toggle && (
        <pressable accessibilityLabel={(expanded ? 'Collapse' : 'Expand')+' sub-issues of #'+item.number} onPress={toggle}>
          <view className="w-[32px] h-[38px] items-center justify-center action">
            <Icon name={expanded?'down':'right'}/>
          </view>
        </pressable>
      )}
      <pressable className="flex-1 min-w-0" onPress={() => select(item)}>
        <view className={'flex-row items-center h-[38px] gap-2 pr-4 hover:bg-card ' + (toggle ? '' : 'pl-8')}>
          {!compact && !depth && (item.priority ? <text className="text-xs text-muted">{item.priority}</text> : <Icon name="bars" />)}
          <text className="w-[52px] font-mono text-xs text-muted">#{item.number}</text>
          <Icon name={item.stage} />
          {!!item.parent && !depth && <Icon name="child" />}
          <text className="flex-1 min-h-0 min-w-0 font-medium" numberOfLines={1}>
            {item.title}
          </text>
          {!!item.parent && <text className="text-xs text-muted leading-[18px]">{item.group === 'Closed' ? item.stage : item.githubStatus || item.stage}</text>}
          {!!item.sync && <text className="text-[11px] text-pending">{item.sync}</text>}
          {!!item.children && (
            <view className="flex-row items-center gap-2">
              <Icon name="child" />
              <text className="text-xs text-muted">{item.children}</text>
            </view>
          )}
          {!compact && !depth && (
            <>
              <text className="text-xs text-[#858690]">{item.revision.slice(0, 10)}</text>
              {item.owners.length ? (
                <text className="rounded-[9px] bg-[#ebeafc] text-[#5652ac] px-[5px] py-0.5 text-[11px]">{item.owners[0][0].toUpperCase()}</text>
              ) : (
                <Icon name="person" />
              )}
            </>
          )}
        </view>
      </pressable>
    </view>
  )
})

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

function Detail({ item, select, close, save, error }) {
  const b = item.branch
  const {width} = useWindowDimensions()
  return (
    <scroll-view className={ios || width < 1020 ? 'flex-1 min-h-0 min-w-0' : 'detail'}>
      <view className="p-3.5 gap-2.5">
        <view className="flex-row items-center gap-2">
          {!!item.stage && <Icon name={item.stage} />}
          <text className="flex-1 min-h-0 min-w-0">
            {item.group === 'Closed' ? item.stage : item.githubStatus || item.stage || item.repo} · #{item.number}{item.assign ? " · " + item.assign : ""}
          </text>
          {!!item.url && <Action icon="github" label="Open issue on GitHub" on={() => openLink(item.url)} />}
          <Action icon="close" on={close} />
        </view>
        {!!item.title && <Editor item={item} save={save} />}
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
        {!!item.children && <text className="mt-2.5 font-semibold text-heading">Sub-issues · {item.items?.length === item.children ? item.items.filter(child=>child.stage === 'Done').length + ' / ' + item.children + ' done' : item.children}</text>}
        {item.items?.map((i) => (
          <Row compact key={i.url} item={i} select={select} />
        ))}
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
        {!!item.body && <text className="mt-2.5 font-semibold text-heading">Description</text>}
        {!!item.body && <Markdown blocks={item.body} />}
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
export default function App() {
  const [account, change] = useState(null)
  const [failed, fail] = useState(false)
  useEffect(() => {
    auth('status')
      .then(change)
      .catch(() => fail(true))
  }, [])
  if (!account)
    return (
      <SafeAreaView className="phone">
        <text className="notice">{failed ? 'Unlock your device and reopen Bakery.' : 'Opening Bakery…'}</text>
      </SafeAreaView>
    )
  if (!ios && !account.id && account.configured) return <Welcome account={account} change={change} />
  return <Board key={account.id || 'guest'} account={account} change={change} />
}
function Board({ account, change }) {
  const request = useCallback((path: string, body?: object) => {
    if (ios) return mobileRequest(path, body, account.id)
    const id = account.id || 'public'
    return body
      ? desktopRequest(path, { ...body, account: id })
      : desktopRequest(path + (path.includes('?') ? '&' : '?') + 'account=' + id)
  }, [account.id])
  const [settings, showSettings] = useState(false)
  const [picking, pick] = useState(true)
  const [repos, setRepos] = useState([])
  const [repo, setRepo] = useState('')
  const [input, type] = useState('')
  const [group, filter] = useState('Open')
  const [queueTab, setQueueTab] = useState('Next')
  const [term, edit] = useState('')
  const [submitted, submit] = useState('')
  const [allRows, setRows] = useState<Ticket[]>([])
  const tree = React.useMemo(() => issueTree(allRows), [allRows])
  const rows = group === 'Search' ? allRows : tree.roots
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
      if (cached) done(cached.data, cached.initial)
      if (id !== sequence.current) return
      if (cached && !force && Date.now() - cached.synced < 60000) return
      const next = await sync(url + 'refresh')
      if (id !== sequence.current) return
      status('')
      done(next.data, next.initial)
    } catch (e) {
      if (id !== sequence.current) return
      status((cached ? 'Showing saved data · ' : '') + e.message)
    }
  }, [sync])
  function list(next, tab, q = '') {
    submit(q)
    pick(!next)
    setRepo(next)
    filter(tab)
    show(null)
    more(50)
    setRows([])
    if (!next)
      return load('repos', (data, initial) => {
        setRepos(data)
        if (initial) list(initial, 'Open')
      })
    load(
      'search?tree=1&repo=' + encodeURIComponent(next) + (q ? '&query=' + encodeURIComponent(q) : ''),
      (data) => {
        setRows(data)
        if (ios && !account.id) setRepos((old) => [next, ...old.filter((r) => r !== next)])
      },
    )
  }
  useEffect(() => {
    list('', 'Open')
  }, [])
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
        status('')
        if (item) {
          const detail = await sync(
            'get?mode=refresh&repo=' + encodeURIComponent(item.repo) + '&number=' + item.number,
          )
          if (!closed && id === sequence.current) show(detail.data)
        }
      } catch (e) {
        if (!closed && id === sequence.current) status(e.message)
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
  const select = useCallback((i) => {
    show((current) => i.url && current?.url === i.url ? current : i)
    load('get?repo=' + encodeURIComponent(i.repo) + '&number=' + i.number, show)
  }, [load])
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
  const indicator = pending && compact && (
    <view className="absolute left-[18px] bottom-[18px]">
      <spinner size={16} color="#70727d" accessibilityLabel="Syncing" />
    </view>
  )
  if ((ios || width < 1020) && item && !picking && !settings)
    return (
      <SafeAreaView className="phone">
        <Detail
          error={message}
          save={save}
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
            if (account.id) load('repos', setRepos, true)
          }}
          group={settings || picking ? '' : group === 'Queue' && queueTab === 'Pull requests' ? queueTab : group}
          rows={rows}
          sync={pending}
          change={changeGroup}
        />
      )}
      {settings && <Settings account={account} change={change} close={() => showSettings(false)}/>}
      <view className={settings ? 'hidden' : 'flex-1 min-h-0 min-w-0'}>
        {compact && !picking && (
          <>
            <view className="flex-row items-center gap-2 px-2 py-[5px]">
              <Action
                icon="repo"
                on={() => {
                  sequence.current++
                  type('')
                  pick(true)
                  if (account.id) load('repos', setRepos, true)
                }}
              >
                {repo}
              </Action>
              <view className="flex-1 min-h-0 min-w-0" />
              <Action icon="settings" label="Open settings" on={()=>showSettings(true)}/>
              {!ios && <Action icon="stack" active={group==='Queue'} on={()=>changeGroup('Queue')}>Queue</Action>}
              {group !== 'Queue' && <Action icon="sync" on={() => refreshNow.current?.()} />}
            </view>
            <view className="flex-row items-center gap-2 px-2 py-[5px]">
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
            account={account}
            current={repo}
            settings={compact ? () => showSettings(true) : null}
            loading={pending}
            input={input}
            type={type}
            repos={repos}
            open={(r) => list(r, 'Open')}
            cancel={repo ? () => pick(false) : null}
          />
        ) : (
          <view className="flex-1 min-h-0 min-w-0 flex-row">
            {group === 'Queue' ? <Queue visible={!settings && !picking} key={repo} repo={repo} account={account} select={select} tab={queueTab} switchTab={setQueueTab}/> :
            <scroll-view key={group + repo} className="flex-1 min-h-0 min-w-0">
              {['In Progress', 'Review', 'Blocked', 'Todo', 'Backlog', 'Draft', 'Done', 'Not planned', 'Duplicate'].map((stage) => {
                const items = visible.filter((i) => i.stage === stage)
                if (!items.length) return null
                return (
                  <view key={stage}>
                    <view className="flex-row items-center gap-2 section">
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
  return ios ? <SafeAreaView className="phone">{workspace}</SafeAreaView> : <view className="app">{workspace}</view>
}
