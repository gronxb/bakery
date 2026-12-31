import React, { useEffect, useRef, useState } from 'react'
import { SafeAreaView } from '@bake-native/react'
import { CameraView, type BarcodeScannedEvent, type CameraPermissionStatus } from './CameraView'
import { PAIRING_SCHEME, type HostSession } from './hostPairing.ts'
import { Icon } from './Icon'
import { pairWithHost } from './mobile'
import { Action } from './Workspace'

type Props = {
  open: boolean
  onClose: () => void
  onPaired: (session: HostSession) => void
}

export function QrScanner({ open, onClose, onPaired }: Props) {
  const [permission, setPermission] = useState<CameraPermissionStatus>('undetermined')
  const [requestTick, setRequestTick] = useState(0)
  const [manualLink, setManualLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [statusText, setStatusText] = useState('Point your camera at the Bakery host QR code.')
  const [errorText, setErrorText] = useState('')
  const pairingRef = useRef(false)
  const lastRejectedRef = useRef<{ value: string; at: number } | null>(null)

  useEffect(() => {
    if (!open) {
      pairingRef.current = false
      lastRejectedRef.current = null
      setBusy(false)
      setErrorText('')
      setManualLink('')
      setStatusText('Point your camera at the Bakery host QR code.')
      return
    }
    setRequestTick((n) => n + 1)
  }, [open])

  if (!open) return null

  async function submitPairing(raw: string, fromCamera: boolean) {
    const trimmed = raw.trim()
    if (!trimmed || pairingRef.current) return
    if (fromCamera) {
      const prev = lastRejectedRef.current
      if (prev && prev.value === trimmed && Date.now() - prev.at < 3000) return
    }
    if (!trimmed.toLowerCase().startsWith(PAIRING_SCHEME + '?')) {
      lastRejectedRef.current = { value: trimmed, at: Date.now() }
      setErrorText('Not a Bakery pairing QR. Open Settings → Mobile companion on your host.')
      return
    }
    pairingRef.current = true
    setBusy(true)
    setErrorText('')
    setStatusText('Connecting to Bakery host…')
    try {
      const session = await pairWithHost(trimmed, { deviceName: 'iPhone' })
      onPaired(session)
    } catch (error) {
      lastRejectedRef.current = { value: trimmed, at: Date.now() }
      setErrorText(error instanceof Error ? error.message : 'Could not connect to Bakery host.')
      setStatusText('Try scanning again or paste a fresh pairing link.')
    } finally {
      pairingRef.current = false
      setBusy(false)
    }
  }

  function handleScan(event: BarcodeScannedEvent) {
    if (!event.data || pairingRef.current) return
    void submitPairing(event.data, true)
  }

  const hasCameraView = import.meta.env.BAKE_TARGET === 'ios' || import.meta.env.BAKE_TARGET === 'android'

  return (
    <view className="absolute inset-0 bg-[#111216]">
      {hasCameraView && permission !== 'denied' ? (
        <CameraView
          className="absolute inset-0"
          active={open && !busy}
          facing="back"
          barcodeTypes={['qr']}
          requestPermission={requestTick > 0}
          onBarcodeScanned={handleScan}
          onPermissionChange={(event) => {
            setPermission(event.status)
            if (event.status === 'denied') {
              setStatusText('Camera access is off. Allow camera access or paste a pairing link below.')
            }
          }}
          onError={(event) => {
            setStatusText(event.message || 'Camera unavailable. Paste a pairing link below.')
          }}
        />
      ) : (
        <view className="flex-1 items-center justify-center p-6">
          <view className="bg-white rounded-2xl p-5 w-full max-w-[340px] gap-3">
            <view className="flex-row items-center gap-2">
              <Icon name="qr" />
              <text className="text-[15px] font-semibold text-ink">Camera access is off</text>
            </view>
            <text className="text-xs text-muted leading-[18px]">
              Allow camera access in iOS Settings to scan the host QR code, or paste the bakery://pair link below.
            </text>
            <Action outlined on={() => setRequestTick((n) => n + 1)}>
              Retry camera permission
            </Action>
          </view>
        </view>
      )}

      <SafeAreaView className="flex-1 justify-between">
        <view className="flex-row items-center justify-between px-4 py-3 bg-[#111216]/80">
          <view className="flex-row items-center gap-2">
            {busy ? <spinner size={16} color="#ffffff" /> : <Icon name="qr" tone="#ffffff" />}
            <text className="text-sm font-semibold text-white">
              {busy ? 'Pairing with host…' : 'Scan Bakery host QR'}
            </text>
          </view>
          <pressable accessibilityLabel="Close QR scanner" onPress={onClose}>
            <view className="px-3 py-1.5 rounded-lg bg-[#2a2c35]">
              <text className="text-xs font-medium text-white">Close</text>
            </view>
          </pressable>
        </view>

        {permission !== 'denied' && (
          <view className="flex-1 items-center justify-center pointer-events-none">
            <view className="w-[228px] h-[228px] rounded-2xl border-2 border-white/80" />
          </view>
        )}

        <view className="px-4 py-4 gap-2.5 bg-[#111216]/90">
          <text className="text-xs text-white/90 leading-[18px]">{statusText}</text>
          {!!errorText && (
            <view className="rounded-lg bg-[#3c1919] px-3 py-2">
              <text className="text-xs text-[#ffb4b0] leading-[17px]">{errorText}</text>
            </view>
          )}
          <view className="flex-row items-center gap-2 rounded-lg bg-white px-2.5 h-[40px]">
            <input
              className="input flex-1 min-h-0 min-w-0 text-ink"
              placeholder="Or paste bakery://pair?..."
              value={manualLink}
              onChange={(e) => setManualLink(e.target.value)}
            />
            <pressable
              accessibilityLabel="Connect using pairing link"
              onPress={() => void submitPairing(manualLink, false)}
            >
              <view className="px-3 py-1.5 rounded-md bg-ink">
                <text className="text-xs font-medium text-white">{busy ? '…' : 'Connect'}</text>
              </view>
            </pressable>
          </view>
        </view>
      </SafeAreaView>
    </view>
  )
}
