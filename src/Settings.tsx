import React, { useEffect, useRef, useState } from 'react'
import { type ViewRef, useWindowDimensions } from '@bake-native/react'
import codex from '../assets/codex.png'
import antigravity from '../assets/antigravity.png'
import { Account } from './Account'
import { Action, Alert } from './Workspace'
import { Icon } from './Icon'
import { copyText, desktopRequest, ios } from './mobile'

type Props = React.ComponentProps<typeof Account> & { close: () => void }

type Kind = 'skill' | 'mcp'
const clients = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' }
type Menu = { kind: Kind; top?: number; bottom?: number; right: number }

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

function InstallCli({report}: {report:(message:string)=>void}) {
  const [state,set] = useState({status:'checking',directory:''})
  async function check(install=false){
    if(install) set({...state,status:'checking'})
    try {
      set(await desktopRequest(install?'install-cli':'cli-status',install?{}:undefined))
    } catch(error) {
      set({...state,status:'error'})
      report(error.message)
    }
  }
  useEffect(()=>{void check()},[])
  return (
    <view className="flex-row items-center py-3.5 gap-3 sectionDivider">
      <view className="flex-1 min-w-0 gap-1">
        <text className="font-medium leading-[20px]">Bakery CLI</text>
        <text className="text-xs text-muted leading-[18px]">
          {state.status==='installed' ? 'Run bakery --help. Include '+state.directory+' in PATH.' :
           state.status==='conflict' ? 'Existing command in '+state.directory+' preserved.' :
           'Run bakery mcp and plan work from your terminal.'}
        </text>
      </view>
      {state.status==='installed' ? <text className="text-xs text-muted">Installed</text> :
       state.status==='checking' ? <text className="text-xs text-muted">Checking…</text> :
       <view className="bg-chosen rounded-lg">
         <Action on={()=>check(state.status==='available')}>{state.status==='available'?'Install CLI':'Recheck'}</Action>
       </view>}
    </view>
  )
}

export function Settings({ account, change, close }: Props) {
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
        open(below + 196 <= ph || y - py < 200
          ? { kind, right, top: below }
          : { kind, right, bottom: ph - (y - py) + 4 })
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
          <view className="gap-3">
            <text className="text-[16px] font-semibold">GitHub account</text>
            <view className="surface p-4 flex-row items-center gap-3">
              <view className="settingIcon">
                <Icon name="github" />
              </view>
              <view className="flex-1 min-w-0">
                <Account account={account} change={change} />
              </view>
            </view>
          </view>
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
