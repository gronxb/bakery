import React, { useEffect, useMemo, useRef, useState } from 'react'
import { type ViewRef, useWindowDimensions } from '@bake-native/react'
import codex from '../assets/codex.png'
import antigravity from '../assets/antigravity.png'
import { Account } from './Account'
import type { HostSession } from './hostPairing.ts'
import { Icon } from './Icon'
import { copyText, desktopRequest, ios } from './mobile'
import { qrSvgPath } from './qr.ts'
import { Action, Alert } from './Workspace'

type Props = React.ComponentProps<typeof Account> & {
  close: () => void
  repo?: string
  hostSession?: HostSession | null
  onScanQr?: () => void
  onDisconnectHost?: () => void
}

type Kind = 'skill' | 'mcp'
const clients = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' }
type Menu = { kind: Kind; top?: number; bottom?: number; right: number }

type MobileHostSessionInfo = {
  id: string
  deviceName: string
  repo?: string
  hostName: string
  createdAt: number
  lastSeenAt: number
  revoked: boolean
}

type MobileHostStatus = {
  running: boolean
  port: number
  hostName: string
  urls: string[]
  pairing: {
    pairingUrl: string
    expiresAt: number
    hostName: string
    repo?: string
  } | null
  sessions: MobileHostSessionInfo[]
}

function formatRemaining(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return min > 0 ? `${min}m ${String(rem).padStart(2, '0')}s` : `${rem}s`
}

function formatLastSeen(ts: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 60) return 'just now'
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago'
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago'
  return Math.floor(sec / 86400) + 'd ago'
}

function DesktopMobileHostCard({ repo, report }: { repo?: string; report: (message: string) => void }) {
  const [status, setStatus] = useState<MobileHostStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  async function loadStatus() {
    try {
      setStatus(await desktopRequest('mobile-host-status'))
    } catch {
      // Ignore transient desktop status load error.
    }
  }

  useEffect(() => {
    void loadStatus()
  }, [])

  useEffect(() => {
    if (!status?.running && !status?.pairing) return
    const timer = setInterval(() => {
      setNow(Date.now())
    }, 1000)
    const poll = setInterval(() => {
      void loadStatus()
    }, 5000)
    return () => {
      clearInterval(timer)
      clearInterval(poll)
    }
  }, [status?.running, status?.pairing?.pairingUrl])

  async function createQr() {
    if (busy) return
    setBusy(true)
    setCopied(false)
    report('')
    try {
      const next = await desktopRequest('mobile-host-pair', repo ? { repo } : {})
      setStatus(next)
      setNow(Date.now())
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not start mobile host pairing.')
    } finally {
      setBusy(false)
    }
  }

  async function startHost() {
    if (busy) return
    setBusy(true)
    report('')
    try {
      setStatus(await desktopRequest('mobile-host-start', {}))
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not start mobile host.')
    } finally {
      setBusy(false)
    }
  }

  async function stopSharing() {
    if (busy) return
    setBusy(true)
    report('')
    try {
      setStatus(await desktopRequest('mobile-host-stop', {}))
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not stop mobile host.')
    } finally {
      setBusy(false)
    }
  }

  async function revoke(sessionId: string) {
    if (busy) return
    setBusy(true)
    report('')
    try {
      setStatus(await desktopRequest('mobile-host-revoke', { sessionId }))
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not disconnect device.')
    } finally {
      setBusy(false)
    }
  }

  async function copyLink() {
    if (!status?.pairing?.pairingUrl) return
    try {
      await copyText(status.pairing.pairingUrl)
      setCopied(true)
    } catch {
      report('Could not copy pairing link.')
    }
  }

  const activePairing =
    status?.pairing && status.pairing.expiresAt > now ? status.pairing : null
  const qr = useMemo(() => {
    if (!activePairing) return null
    try {
      return qrSvgPath(activePairing.pairingUrl, 3)
    } catch {
      return null
    }
  }, [activePairing?.pairingUrl])
  const activeSessions = (status?.sessions ?? []).filter((s) => !s.revoked)

  return (
    <view className="gap-3">
      <text className="text-[16px] font-semibold">Mobile companion (iOS)</text>
      <view className="surface p-4 gap-4">
        <view className="flex-row items-center gap-3">
          <view className="settingIcon">
            <Icon name="phone" />
          </view>
          <view className="flex-1 min-w-0 gap-0.5">
            <text className="font-medium leading-[20px]">
              {status?.running ? 'Host ready for mobile viewers' : 'Pair Bakery iOS via QR'}
            </text>
            <text className="text-xs text-muted leading-[18px]">
              {status?.running
                ? 'Read-only live view of Build loop, Factory map, PRs, and issues on this host.'
                : 'Generate a one-time QR code so Bakery on iPhone can sign in and watch live status.'}
            </text>
          </view>
          <view className="flex-row items-center gap-2 shrink-0">
            {!status?.running && activeSessions.length > 0 && (
              <Action outlined on={() => void startHost()}>
                Start host
              </Action>
            )}
            <view className="bg-chosen rounded-lg">
              <Action icon="qr" on={() => void createQr()}>
                {busy ? 'Working…' : activePairing ? 'New QR' : 'Show QR'}
              </Action>
            </view>
            {status?.running && (
              <Action outlined on={() => void stopSharing()}>
                Stop
              </Action>
            )}
          </view>
        </view>

        {activePairing && (
          <view className="sectionDivider pt-4 flex-row flex-wrap items-center gap-5">
            {qr && (
              <view className="p-2.5 rounded-xl bg-white border border-divider shrink-0">
                <svg width="164" height="164" viewBox={qr.viewBox}>
                  <path d={qr.path} fill="#19191b" />
                </svg>
              </view>
            )}
            <view className="flex-1 min-w-[200px] gap-2">
              <text className="text-sm font-semibold text-ink">
                {qr ? 'Scan with Bakery on iPhone' : 'Copy pairing link for Bakery iPhone'}
              </text>
              <text className="text-xs text-muted leading-[18px]">
                One-time pairing code · expires in {formatRemaining(activePairing.expiresAt - now)}
                {activePairing.repo ? ' · ' + activePairing.repo : ''}
              </text>
              {!!status?.urls.length && (
                <text className="font-mono text-[11px] text-muted leading-[16px]" numberOfLines={3}>
                  {status.urls.join(' · ')}
                </text>
              )}
              <view className="flex-row flex-wrap items-center gap-2 pt-1">
                <Action outlined icon={copied ? 'check' : 'copy'} on={() => void copyLink()}>
                  {copied ? 'Copied link' : 'Copy pairing link'}
                </Action>
              </view>
            </view>
          </view>
        )}

        {activeSessions.length > 0 && (
          <view className="sectionDivider pt-3 gap-2">
            <text className="text-xs font-semibold text-heading">
              {status?.running
                ? 'Connected devices · ' + activeSessions.length
                : 'Paired devices (host stopped) · ' + activeSessions.length}
            </text>
            {activeSessions.map((s) => (
              <view key={s.id} className="flex-row items-center gap-2 py-1">
                <view
                  className="statusDot shrink-0"
                  style={{ backgroundColor: status?.running ? '#218968' : '#999ba4' }}
                />
                <view className="flex-1 min-w-0">
                  <text className="text-xs font-medium text-ink" numberOfLines={1}>
                    {s.deviceName}
                    {s.repo ? ' · ' + s.repo : ''}
                  </text>
                  <text className="text-[11px] text-muted" numberOfLines={1}>
                    {status?.running
                      ? 'Last seen ' + formatLastSeen(s.lastSeenAt, now) + ' · read-only'
                      : 'Host stopped · Click Start host to resume'}
                  </text>
                </view>
                <Action outlined on={() => void revoke(s.id)}>
                  Revoke
                </Action>
              </view>
            ))}
          </view>
        )}
      </view>
    </view>
  )
}

function InstallMenu({
  menu,
  dismiss,
  report,
}: {
  menu: Menu
  dismiss: () => void
  report: (message: string) => void
}) {
  const skill = menu.kind === 'skill'
  const [states, set] = useState<Record<string, string>>({})
  const [copied, mark] = useState(false)
  const [busy, working] = useState(false)
  const update = (id: string, status: string) => set((old) => ({ ...old, [id]: status }))
  useEffect(() => {
    for (const client of Object.keys(clients)) {
      desktopRequest(menu.kind + '-status?client=' + client)
        .then((r) => update(client, skill ? (r.installed ? 'configured' : 'available') : r.status))
        .catch(() => update(client, 'error'))
    }
  }, [])
  async function install(ids: string[]) {
    if (busy) return
    working(true)
    const errors: string[] = []
    for (const client of ids) {
      update(client, 'installing')
      try {
        const result = await desktopRequest(skill ? 'install-skill' : 'setup-mcp', { client })
        const state = skill && result.installed ? 'configured' : result.status
        update(client, state)
        if (state !== 'configured')
          errors.push(
            clients[client] +
              ' · ' +
              (state === 'conflict' ? 'Existing entry preserved' : 'Check your CLI installation'),
          )
      } catch (e) {
        update(client, 'error')
        errors.push(clients[client] + ' · ' + e.message)
      }
    }
    working(false)
    if (errors.length) {
      dismiss()
      report(errors.join('\n'))
    }
  }
  async function copy() {
    try {
      const text = skill
        ? await desktopRequest('skill-markdown')
        : JSON.stringify(await desktopRequest('mcp-config'), null, 2)
      await copyText(text)
      mark(true)
    } catch {
      dismiss()
      report(skill ? 'Could not copy the skill.' : 'Could not copy the MCP configuration.')
    }
  }
  const available = Object.keys(clients).filter((id) => states[id] === 'available')
  return (
    <view className="absolute inset-0">
      <pressable className="absolute inset-0" accessibilityLabel="Close agent menu" onPress={dismiss} />
      <view
        className="surface bg-white w-[234px] p-1.5"
        style={{ position: 'absolute', right: menu.right, top: menu.top, bottom: menu.bottom }}
      >
        <Action icon={copied ? 'check' : 'copy'} on={copy}>
          {copied ? 'Copied' : skill ? 'Copy Skill Markdown' : 'Copy MCP config'}
        </Action>
        {available.length > 0 && Object.keys(states).length === Object.keys(clients).length && (
          <Action icon="plus" on={() => install(available)}>
            {skill ? 'Install for all' : 'Set up for all'}
          </Action>
        )}
        <view className="sectionDivider mt-1 pt-1">
          {Object.entries(clients).map(([id, name]) => {
            const state = states[id]
            return (
              <pressable
                key={id}
                accessibilityLabel={name}
                onPress={() => {
                  if (state === 'available' || state === 'error') install([id])
                }}
              >
                <view className="flex-row items-center gap-2 action">
                  {id === 'claude' ? (
                    <Icon name="claude" />
                  ) : (
                    <image
                      source={id === 'codex' ? codex : antigravity}
                      style={{ width: 16, height: 16 }}
                      resizeMode="contain"
                      alt=""
                    />
                  )}
                  <text className="flex-1 leading-[20px]">{name}</text>
                  {state === 'configured' ? (
                    <Icon name="Done" />
                  ) : !state || state === 'installing' ? (
                    <spinner size={14} />
                  ) : state !== 'available' ? (
                    <text className="text-xs text-pending">
                      {state === 'conflict' ? 'Existing' : state === 'error' ? 'Retry' : 'No CLI'}
                    </text>
                  ) : null}
                </view>
              </pressable>
            )
          })}
        </view>
      </view>
    </view>
  )
}

function InstallCli({ report }: { report: (message: string) => void }) {
  const [state, set] = useState({ status: 'checking', directory: '' })
  async function check(install = false) {
    if (install) set({ ...state, status: 'checking' })
    try {
      set(await desktopRequest(install ? 'install-cli' : 'cli-status', install ? {} : undefined))
    } catch (error) {
      set({ ...state, status: 'error' })
      report(error.message)
    }
  }
  useEffect(() => {
    void check()
  }, [])
  return (
    <view className="flex-row items-center py-3.5 gap-3 sectionDivider">
      <view className="flex-1 min-w-0 gap-1">
        <text className="font-medium leading-[20px]">Bakery CLI</text>
        <text className="text-xs text-muted leading-[18px]">
          {state.status === 'installed'
            ? 'Run bakery --help. Include ' + state.directory + ' in PATH.'
            : state.status === 'conflict'
              ? 'Existing command in ' + state.directory + ' preserved.'
              : 'Run bakery mcp and plan work from your terminal.'}
        </text>
      </view>
      {state.status === 'installed' ? (
        <text className="text-xs text-muted">Installed</text>
      ) : state.status === 'checking' ? (
        <text className="text-xs text-muted">Checking…</text>
      ) : (
        <view className="bg-chosen rounded-lg">
          <Action on={() => check(state.status === 'available')}>
            {state.status === 'available' ? 'Install CLI' : 'Recheck'}
          </Action>
        </view>
      )}
    </view>
  )
}

export function Settings({ account, change, close, repo, hostSession, onScanQr, onDisconnectHost }: Props) {
  const [menu, open] = useState<Menu>()
  const [error, report] = useState('')
  const panel = useRef<ViewRef>(null)
  const skillButton = useRef<ViewRef>(null)
  const mcpButton = useRef<ViewRef>(null)
  const { width, height } = useWindowDimensions()
  useEffect(() => open(undefined), [width, height])
  function show(kind: Kind) {
    report('')
    const button = kind === 'skill' ? skillButton : mcpButton
    button.current?.measureInWindow((_, y, _w, h) =>
      panel.current?.measureInWindow((_px, py, pw, ph) => {
        const below = y - py + h + 4
        // Match the centered content column, its padding and the card inset.
        const right = Math.max(0, (pw - 660) / 2) + 20 + 17
        open(
          below + 196 <= ph || y - py < 200
            ? { kind, right, top: below }
            : { kind, right, bottom: ph - (y - py) + 4 },
        )
      }),
    )
  }
  return (
    <view ref={panel} className="flex-1 min-h-0 bg-white">
      <view className="bar flex-row items-center gap-2 shrink-0">
        <Icon name="settings" />
        <text className="font-medium flex-1">Settings</text>
        <Action icon="close" label="Close settings" on={close} />
      </view>
      <scroll-view className="flex-1 min-h-0">
        <view className="w-full max-w-[660px] self-center px-5 py-8 gap-7">
          {ios && (
            <view className="gap-3">
              <text className="text-[16px] font-semibold">Bakery host</text>
              <view className="surface p-4 gap-3">
                {hostSession ? (
                  <>
                    <view className="flex-row items-center gap-3">
                      <view className="settingIcon">
                        <Icon name="terminal" />
                      </view>
                      <view className="flex-1 min-w-0 gap-0.5">
                        <view className="flex-row items-center gap-1.5">
                          <view className="statusDot shrink-0" style={{ backgroundColor: '#218968' }} />
                          <text className="font-medium text-sm text-ink" numberOfLines={1}>
                            {hostSession.hostName}
                          </text>
                        </view>
                        <text className="font-mono text-[11px] text-muted" numberOfLines={1}>
                          {hostSession.url.replace(/^https?:\/\//, '')}
                        </text>
                        <text className="text-xs text-muted" numberOfLines={1}>
                          {hostSession.account?.login ? '@' + hostSession.account.login + ' · ' : ''}
                          {hostSession.repo ? hostSession.repo + ' · ' : ''}
                          Read-only live mirror
                        </text>
                      </view>
                    </view>
                    <view className="flex-row flex-wrap items-center gap-2 sectionDivider pt-3">
                      {onScanQr && (
                        <Action icon="qr" outlined on={onScanQr}>
                          Scan new QR
                        </Action>
                      )}
                      {onDisconnectHost && (
                        <Action outlined on={onDisconnectHost}>
                          Disconnect host
                        </Action>
                      )}
                    </view>
                  </>
                ) : (
                  <view className="gap-3">
                    <view className="flex-row items-center gap-3">
                      <view className="settingIcon">
                        <Icon name="qr" />
                      </view>
                      <view className="flex-1 min-w-0 gap-0.5">
                        <text className="font-medium leading-[20px]">Not connected to a host</text>
                        <text className="text-xs text-muted leading-[18px]">
                          Scan a Bakery host QR code to view live Agent Queue, Build loop, and Factory map.
                        </text>
                      </view>
                    </view>
                    {onScanQr && (
                      <view className="bg-chosen rounded-lg self-start">
                        <Action icon="qr" on={onScanQr}>
                          Scan Host QR
                        </Action>
                      </view>
                    )}
                  </view>
                )}
              </view>
            </view>
          )}
          <view className="gap-3">
            <text className="text-[16px] font-semibold">
              {ios ? 'Standalone GitHub account' : 'GitHub account'}
            </text>
            <view className="surface p-4 flex-row items-center gap-3">
              <view className="settingIcon">
                <Icon name="github" />
              </view>
              <view className="flex-1 min-w-0">
                <Account account={account} change={change} />
              </view>
            </view>
          </view>
          {!ios && <DesktopMobileHostCard repo={repo} report={report} />}
          {!ios && (
            <view className="gap-3">
              <text className="text-[16px] font-semibold">Skills, MCP &amp; CLI</text>
              <view className="surface px-4">
                {(['skill', 'mcp'] as const).map((kind) => {
                  const skill = kind === 'skill'
                  return (
                    <view
                      key={kind}
                      className={'flex-row items-center py-3.5 gap-3 ' + (skill ? '' : 'sectionDivider')}
                    >
                      <view className="flex-1 min-w-0 gap-1">
                        <text className="font-medium leading-[20px]">
                          {skill ? 'Bakery skill' : 'Bakery MCP server'}
                        </text>
                        <text className="text-xs text-muted leading-[18px]">
                          {skill
                            ? 'Teach agents to plan parallel work and verify each handoff.'
                            : 'Connect an agent to issues, pull requests and reservations with bakery mcp.'}
                        </text>
                      </view>
                      <view ref={skill ? skillButton : mcpButton} className="bg-chosen rounded-lg">
                        <Action label={skill ? 'Install skill' : 'Setup MCP'} on={() => show(kind)}>
                          {skill ? 'Add' : 'Set up'}
                        </Action>
                      </view>
                    </view>
                  )
                })}
                <InstallCli report={report} />
              </view>
            </view>
          )}
        </view>
      </scroll-view>
      {menu && <InstallMenu menu={menu} dismiss={() => open(undefined)} report={report} />}
      <Alert message={error} dismiss={() => report('')} />
    </view>
  )
}
