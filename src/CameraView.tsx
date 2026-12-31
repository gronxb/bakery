import { defineCustomView, type ViewProps } from '@bake-native/react'

export type CameraFacing = 'back' | 'front'
export type CameraPermissionStatus = 'granted' | 'denied' | 'undetermined'

export type BarcodeScannedEvent = {
  type: string
  data: string
}

export type CameraPermissionEvent = {
  granted: boolean
  status: CameraPermissionStatus
  canAskAgain: boolean
}

export type CameraErrorEvent = {
  message: string
}

export type CameraReadyEvent = {
  facing: CameraFacing
}

export type CameraViewProps = ViewProps & {
  active?: boolean
  facing?: CameraFacing
  barcodeTypes?: readonly string[]
  requestPermission?: boolean
  onBarcodeScanned?: (event: BarcodeScannedEvent) => void
  onPermissionChange?: (event: CameraPermissionEvent) => void
  onReady?: (event: CameraReadyEvent) => void
  onError?: (event: CameraErrorEvent) => void
}

// Backed by BakeNativeKit's built-in AVFoundation BakeCameraView on iOS (and CameraX on Android).
export const CameraView = defineCustomView<CameraViewProps>({
  name: 'CameraView',
  serializePayload: (props) => ({
    active: props.active ?? true,
    facing: props.facing ?? 'back',
    barcodeTypes: props.barcodeTypes ?? ['qr'],
    requestPermission: props.requestPermission ?? false,
  }),
  onEvent: (ev, props) => {
    const detail = (ev.detail ?? {}) as Record<string, unknown>
    if (ev.type === 'permission') {
      const granted = Boolean(detail.granted)
      const raw = detail.status
      const status: CameraPermissionStatus =
        raw === 'granted' || raw === 'denied' || raw === 'undetermined'
          ? raw
          : granted
            ? 'granted'
            : 'denied'
      props.onPermissionChange?.({
        granted,
        status,
        canAskAgain: detail.canAskAgain !== false,
      })
    } else if (ev.type === 'barcodeScanned' && typeof detail.data === 'string') {
      props.onBarcodeScanned?.({
        type: typeof detail.type === 'string' ? detail.type : 'qr',
        data: detail.data,
      })
    } else if (ev.type === 'ready') {
      props.onReady?.({ facing: detail.facing === 'front' ? 'front' : 'back' })
    } else if (ev.type === 'error' && typeof detail.message === 'string') {
      props.onError?.({ message: detail.message })
    }
  },
})
