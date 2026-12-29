import { transport } from '@renderer/lib/transport'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import { useEffect, useRef, useState } from 'react'
import { useTransportMirror } from './use-transport-mirror'

type Status =
  'checking' | 'missing' | 'disabled' | 'ready' | 'failed' | 'incompatible'

/** Check on entry to a video draft and on return from tool settings. */
export function useVideoToolStatus(active: boolean) {
  const [status, setStatus] = useState<Status>('checking')
  const { refresh } = useTransportMirror({
    events: [Events.MediaToolsChanged],
    refreshOnSettingsSave: true,
    refetchOnVisibility: true,
    load: async (stale) => {
      if (!active) {
        setStatus('checking')
        return
      }
      try {
        const result = (await transport.invoke(Queries.GetYtdlpDetection)) as {
          available: boolean
          failureReason?: 'unsupported' | 'failed'
          enabled: boolean
        }
        if (
          typeof result?.available !== 'boolean' ||
          typeof result.enabled !== 'boolean'
        )
          throw new Error('Tool status unavailable')
        if (!stale())
          setStatus(
            !result.available
              ? result.failureReason === 'unsupported'
                ? 'incompatible'
                : result.failureReason === 'failed'
                  ? 'failed'
                  : 'missing'
              : result.enabled
                ? 'ready'
                : 'disabled'
          )
      } catch (error) {
        if (!stale()) setStatus('failed')
        throw error
      }
    },
  })
  const wasActive = useRef(active)
  useEffect(() => {
    if (active !== wasActive.current) void refresh()
    wasActive.current = active
  }, [active, refresh])
  return { status, refresh }
}
