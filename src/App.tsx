import React, { useState, useEffect, useRef, useCallback, memo } from 'react'
import { View as V, Text as T, Pressable, ScrollView, SafeAreaView, useWindowDimensions, ActivityIndicator } from '@bake-native/react'
import type { Ticket } from './issues.ts'
import { Icon } from './Icon'
import { Action as Button, Picker, Sidebar, Alert } from './Workspace'
import { Queue } from './Queue'
import { Editor } from './Editor'
import { Markdown } from './Markdown'
import { AppState } from '@bake-native/core'
import { Welcome } from './Welcome'
import { Account } from './Account'
import { ios, auth, mobileRequest, openLink, desktopRequest } from './mobile'
import './styles.css'

const Row = memo(function Row({ item, select, selected, compact }: {item: Ticket; select: (item: Ticket) => void; selected?: boolean; compact: boolean}) {
  return (
    <Pressable onPress={() => select(item)}>
      <V className={'line row ' + (selected ? 'selected' : '')}>
        {!compact && (item.priority ? <T className="muted">{item.priority}</T> : <Icon name="bars" />)}
        <T className="id">#{item.number}</T>
        <Icon name={item.stage} />
        {item.parent && <Icon name="child" />}
        <T className="grow subject" numberOfLines={1}>
          {item.title}
        </T>
        {!!item.sync && <T className="pending">{item.sync}</T>}
        {!!item.children && (
          <V className="line">
            <Icon name="child" />
            <T className="muted">{item.children}</T>
          </V>
        )}
        {!compact && (
          <>
            <T className="date">{item.revision.slice(0, 10)}</T>
            {item.owners.length ? (
              <T className="avatar">{item.owners[0][0].toUpperCase()}</T>
            ) : (
              <Icon name="person" />
            )}
          </>
        )}
      </V>
    </Pressable>
  )
})
function Detail({ item, select, close, save, error }) {
  const b = item.branch
  const {width} = useWindowDimensions()
  return (
    <ScrollView className={ios || width < 1020 ? 'grow' : 'detail'}>
      <V className="panel">
        <V className="line">
          {!!item.stage && <Icon name={item.stage} />}
          <T className="grow">
            {item.workflow && item.workflow !== 'unplanned' ? item.workflow : item.stage || item.repo} · #{item.number}{item.assign ? " · " + item.assign : ""}
          </T>
          {!!item.url && <Button icon="github" label="Open issue on GitHub" on={() => openLink(item.url)} />}
          <Button icon="close" on={close} />
        </V>
        {!!item.title && <Editor item={item} save={save} />}
        {!!item.labels?.length && <T>{item.labels.join('  ')}</T>}
        {item.parent && (
          <Button
            on={() =>
              select({
                repo: item.parent.repository.nameWithOwner,
                number: item.parent.number,
                url: item.parent.url,
              })
            }
          >
            ↑ Parent #{item.parent.number}
          </Button>
        )}
        {!!item.children && <T className="heading">Sub-issues · {item.children}</T>}
        {item.items?.map((i) => (
          <Row compact key={i.url} item={i} select={select} />
        ))}
        {!!item.pulls && (
          <>
            <T className="heading">Delivery · {item.pullCount} linked PRs</T>
            <T>
              {b?.name} {b?.target.oid.slice(0, 8)}　CI {b?.target.statusCheckRollup?.state || 'unknown'}
            </T>
            {item.pulls.map((p) => (
              <Pressable key={p.url} onPress={() => openLink(p.url)}>
                <V className="card">
                  <T>
                    #{p.number} ↗　{p.state} → {p.base}　{p.review || 'No decision'}
                  </T>
                  <T className="muted">
                    CI {p.ci || 'unknown'} · Queue {p.queue ?? '—'} · In {b?.name}{' '}
                    {p.included == null ? 'unknown' : p.included ? 'yes' : 'no'}
                  </T>
                </V>
              </Pressable>
            ))}
          </>
        )}
        {!item.items && !error && (
          <V className="loadingBody">
            <ActivityIndicator size={20} color="#777985" accessibilityLabel="Loading issue" />
          </V>
        )}
        {!!item.body && <T className="heading">Description</T>}
        {!!item.body && <Markdown blocks={item.body} />}
        {!!item.comments?.length && <T className="heading">Recent comments</T>}
        {item.comments?.map((c) => (
          <V className="comment" key={c.url}>
            <Markdown blocks={c.body} />
          </V>
        ))}
      </V>
    </ScrollView>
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
        <T className="notice">{failed ? 'Unlock your device and reopen Bakery.' : 'Opening Bakery…'}</T>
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
  const [picking, pick] = useState(true)
  const [repos, setRepos] = useState([])
  const [repo, setRepo] = useState('')
  const [input, type] = useState('')
  const [group, filter] = useState('Open')
  const [term, edit] = useState('')
  const [submitted, submit] = useState('')
  const [rows, setRows] = useState<Ticket[]>([])
  const [item, show] = useState(null)
  const [limit, more] = useState(50)
  const [message, status] = useState('')
  const sequence = useRef(0)
  const [pending, count] = useState(0)
  const refreshNow = useRef(null)
  const sync = useCallback(async (url) => {
    count((n) => n + 1)
    try {
      return await request(url)
    } finally {
      count((n) => n - 1)
    }
  }, [request])
  const load = useCallback(async (path, done, force = false) => {
    const id = ++sequence.current
    status('')
    const url = path + (path.includes('?') ? '&' : '?') + 'mode='
    let cached
    try {
      cached = await request(url + 'cache')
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
  }, [request, sync])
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
      'search?repo=' + encodeURIComponent(next) + (q ? '&query=' + encodeURIComponent(q) : ''),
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
    if (!repo || picking || group === 'Queue') return
    let running = false,
      closed = false
    async function refresh() {
      if (running || closed || AppState.currentState === 'background') return
      const id = sequence.current
      running = true
      try {
        const result = await sync(
          'search?mode=refresh&repo=' + encodeURIComponent(repo) + '&query=' + encodeURIComponent(submitted),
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
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh()
    })
    const timer = setInterval(refresh, 300000)
    return () => {
      refreshNow.current = null
      closed = true
      subscription.remove()
      clearInterval(timer)
    }
  }, [repo, picking, submitted, item?.url, group])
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
        'search?mode=cache&repo=' + encodeURIComponent(repo) + '&query=' + encodeURIComponent(submitted),
      )
      if (id === sequence.current && cached) setRows(cached.data)
    } catch (e) {
      if (id === sequence.current) status(e.message)
    }
  }
  function changeGroup(g) {
    edit('')
    if (group === 'Search' || message || picking || group === 'Queue') return list(repo, g)
    sequence.current++
    show(null)
    filter(g)
    more(50)
  }
  const visible = group === 'Search' ? rows : rows.filter((i) => i.group === group)
  const {width} = useWindowDimensions()
  const compact = ios || width < 760
  const Root = ios ? SafeAreaView : V
  const indicator = pending > 0 && (ios || !repo) && (
    <V className="corner">
      <ActivityIndicator size={16} color="#70727d" accessibilityLabel="Syncing" />
    </V>
  )
  if ((ios || width < 1020) && item && !picking)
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
  return (
    <Root className={ios ? 'phone' : 'app'}>
      {!compact && !!repo && (
        <Sidebar
          repo={repo}
          pick={() => {
            sequence.current++
            type('')
            pick(true)
            if (account.id) load('repos', setRepos, true)
          }}
          group={group}
          rows={rows}
          sync={pending > 0}
          change={changeGroup}
        />
      )}
      <V className="grow">
        {compact && !picking && (
          <>
            <V className="line phoneBar">
              <Button
                icon="repo"
                on={() => {
                  sequence.current++
                  type('')
                  pick(true)
                  if (account.id) load('repos', setRepos, true)
                }}
              >
                {repo}
              </Button>
              <V className="grow" />
              {!ios && <Button icon="stack" active={group==='Queue'} on={()=>changeGroup('Queue')}>Queue</Button>}
              {group !== 'Queue' && <Button icon="sync" on={() => refreshNow.current?.()} />}
            </V>
            <V className="line phoneBar">
              {['Open', 'Active', 'Closed'].map((g) => (
                <Button key={g} active={group === g} on={() => changeGroup(g)}>
                  {g}
                </Button>
              ))}
               {group!=='Queue' && <T className="muted">{visible.length}</T>}
            </V>
            {group !== 'Queue' && <V className="line field phoneSearch">
              <input
                className="input grow"
                placeholder="Search issues"
                value={term}
                onChange={(e) => edit(e.target.value)}
              />
              <Button icon="search" on={() => list(repo, term.trim() ? 'Search' : 'Open', term.trim())} />
            </V>}
          </>
        )}
        {!compact && !picking && group !== 'Queue' && (
          <V className="line bar">
            <Icon name="stack" />
            <T className="subject">Issues</T>
            <T className="muted"> / </T>
            <T className="grow">{group}</T>

            <V className="line field search">
              <input
                className="input grow"
                placeholder="Search all issues"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') list(repo, term.trim() ? 'Search' : 'Open', term.trim())
                }}
                value={term}
                onChange={(e) => edit(e.target.value)}
              />
              <Button icon="search" on={() => list(repo, term.trim() ? 'Search' : 'Open', term.trim())} />
            </V>
            <Button icon="sync" on={() => refreshNow.current?.()} />
          </V>
        )}
        {picking ? (
          <Picker
            account={account}
            login={<Account account={account} change={change} />}
            input={input}
            type={type}
            repos={repos}
            open={(r) => list(r, 'Open')}
            cancel={repo ? () => pick(false) : null}
          />
        ) : (
          <V className="content">
            {group === 'Queue' ? <Queue key={repo} repo={repo} account={account} select={select}/> :
            <ScrollView key={group + repo} className="grow">
              {['In Progress', 'Review', 'Blocked', 'Todo', 'Backlog', 'Done'].map((stage) => {
                const items = visible.filter((i) => i.stage === stage)
                if (!items.length) return null
                return (
                  <V key={stage}>
                    <V className="line section">
                      <Icon name="down" />
                      <Icon name={stage} />
                      <T className="subject">{stage}</T>
                      <T className="muted">{items.length}</T>
                    </V>
                    {items.slice(0, limit).map((i) => (
                      <Row
                        key={i.url}
                        item={i}
                        select={select}
                        compact={compact || !!item}
                        selected={item?.url === i.url}
                      />
                    ))}
                    {items.length > limit && <Button on={() => more(limit + 50)}>Show more</Button>}
                  </V>
                )
              })}
              {!pending && !message && !visible.length && <T className="notice">No matching issues</T>}
            </ScrollView>}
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
          </V>
        )}
      </V>
      <Alert message={message} dismiss={()=>status('')} />
      {indicator}
    </Root>
  )
}
