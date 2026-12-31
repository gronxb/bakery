import React, { useState } from 'react'
import { SafeAreaView } from '@bake-native/react'
import type { HostSession } from './hostPairing.ts'
import { Icon } from './Icon'
import { pairWithHost } from './mobile'

const loaf =
  'M32 132 C32 90 85 43 147 36 L116 81 C111 90 122 96 129 88 L166 35 L193 36 L164 80 C158 90 171 96 177 87 L210 40 C253 51 281 89 281 132 Q281 151 261 151 H52 Q32 151 32 132Z'

type Props = {
  onScan: () => void
  onPaired: (session: HostSession) => void
  onStandalone: () => void
}

export function HostConnect({ onScan, onPaired, onStandalone }: Props) {
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function connectByLink() {
    const trimmed = link.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError('')
    try {
      const session = await pairWithHost(trimmed, { deviceName: 'iPhone' })
      onPaired(session)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not connect to host.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <SafeAreaView className="phone">
      <scroll-view className="flex-1 min-h-0">
        <view className="px-6 py-10 gap-6 w-full max-w-[420px] self-center">
          <view className="flex-row items-center gap-3">
            <view className="bg-ink rounded-[9px]">
              <svg width="32" height="32" viewBox="0 -63 312 312">
                <path d={loaf} fill="#fff" />
              </svg>
            </view>
            <view>
              <text className="text-[20px] font-semibold text-ink">Bakery</text>
              <text className="text-xs text-muted">Mobile companion</text>
            </view>
          </view>

          <view className="gap-2">
            <text className="text-[24px] font-semibold text-ink leading-[30px]">
              Connect to your Bakery host
            </text>
            <text className="text-sm text-muted leading-[21px]">
              Scan the pairing QR code on your Mac or coordinator to see the live build loop, factory map, pull requests, and issues.
            </text>
          </view>

          <view className="surface p-4 gap-3 bg-card">
            <view className="flex-row items-start gap-2.5">
              <text className="font-mono text-xs font-semibold text-heading w-4">1</text>
              <text className="flex-1 text-xs text-heading leading-[18px]">
                On your host, open Bakery Settings → Mobile companion, or run bakery host owner/repo --qr.
              </text>
            </view>
            <view className="flex-row items-start gap-2.5">
              <text className="font-mono text-xs font-semibold text-heading w-4">2</text>
              <text className="flex-1 text-xs text-heading leading-[18px]">
                Scan the one-time QR code over Wi-Fi, Tailscale, or HTTPS.
              </text>
            </view>
            <view className="flex-row items-start gap-2.5">
              <text className="font-mono text-xs font-semibold text-heading w-4">3</text>
              <text className="flex-1 text-xs text-heading leading-[18px]">
                Inspect the live software factory and issues in real time (read-only).
              </text>
            </view>
          </view>

          <pressable accessibilityLabel="Scan host QR code" onPress={onScan}>
            <view className="flex-row items-center justify-center gap-2 githubLogin">
              <Icon name="qr" tone="#ffffff" />
              <text className="text-sm font-semibold text-white">Scan Host QR</text>
            </view>
          </pressable>

          <view className="gap-2">
            <text className="text-xs font-medium text-heading">Or paste a pairing link</text>
            <view className="flex-row items-center gap-2 field pr-1.5">
              <input
                className="input flex-1 min-h-0 min-w-0"
                placeholder="bakery://pair?..."
                value={link}
                onChange={(e) => setLink(e.target.value)}
              />
              <pressable accessibilityLabel="Connect with pairing link" onPress={() => void connectByLink()}>
                <view className="px-3 py-1.5 rounded-md bg-chosen">
                  <text className="text-xs font-medium text-ink">{busy ? 'Pairing…' : 'Connect'}</text>
                </view>
              </pressable>
            </view>
            {!!error && (
              <view className="rounded-lg bg-[#fff2f1] border border-[#f3bfbb] px-3 py-2">
                <text className="text-xs text-danger leading-[17px]">{error}</text>
              </view>
            )}
          </view>

          <view className="sectionDivider pt-4 items-center">
            <pressable accessibilityLabel="Use standalone GitHub mode" onPress={onStandalone}>
              <view className="px-3 py-2 rounded-lg action">
                <text className="text-xs font-medium text-muted">Continue without host (GitHub direct)</text>
              </view>
            </pressable>
          </view>
        </view>
      </scroll-view>
    </SafeAreaView>
  )
}
