import type {Component} from 'solid-js'
import {Show, createSignal, onCleanup, onSettled} from 'solid-js'
import {start, type Camera} from '@forgesworn/qr/camera'

export type ScannerProps = {
  // called once with the first QR payload that `accept` (if given) lets through
  onScan: (value: string) => void
  accept?: (value: string) => boolean
}

// whether this browser even exposes the camera API at all - a cheap,
// synchronous prerequisite check (no permission prompt, no device probe)
// for hasCameraDevice below, and the one ScanToggle falls back to showing
// while that async probe is still pending, so a browser that DOES have a
// camera doesn't flash the scan button away and back.
export const canScan = (): boolean =>
  typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia

// whether this device actually has a camera to scan with, not just the
// browser API for one - canScan() alone stays true on a desktop/laptop
// with zero webcams (the API exists, there's simply nothing to open), which
// used to mean tapping the scan button always "worked" right up until
// getUserMedia rejected and Scanner showed a wrong "Camera access was
// denied" error for what was actually "no camera exists". enumerateDevices
// lists every input device - including its `kind` - without requesting
// permission first (labels are blank until permission is granted, but
// `kind` itself is always populated), so this needs no user prompt to
// answer honestly. Never throws: an environment that can't enumerate at
// all (permissions-policy denial, an unusual embedded webview) is treated
// the same as "no camera" - the button stays hidden rather than risk
// showing one that can't work.
export const hasCameraDevice = async (): Promise<boolean> => {
  if (!canScan()) return false
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.some(d => d.kind === 'videoinput')
  } catch {
    return false
  }
}

// The shared worker handles camera selection, backpressure and decoding.
const Scanner: Component<ScannerProps> = props => {
  let videoRef: HTMLVideoElement | undefined
  let camera: Camera | undefined
  const [error, setError] = createSignal<string | null>(null)
  const stop = () => {
    camera?.stop()
    camera = undefined
  }

  onSettled(() => {
    if (!canScan() || !videoRef) {
      setError('Camera access is not available in this browser.')
      return
    }
    camera = start(
      videoRef,
      (_, frame) => {
        for (const {text} of frame.hits) {
          if (!text || (props.accept && !props.accept(text))) continue
          stop()
          props.onScan(text)
          return
        }
      },
      {
        interval: 250,
        maxCodes: 4,
        onError(err) {
          setError(
            err instanceof DOMException && err.name === 'NotFoundError'
              ? 'No camera was found.'
              : 'Camera access was denied.'
          )
        }
      }
    )
  })

  onCleanup(stop)

  return (
    <Show
      when={error()}
      fallback={
        // playsinline/muted so iOS Safari renders the stream inline
        // instead of forcing fullscreen playback
        <video ref={videoRef} class="scanner" playsinline muted />
      }
    >
      <p class="warning">{error()} Paste the note instead, below.</p>
    </Show>
  )
}
export default Scanner
