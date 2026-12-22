import { transport } from '@renderer/lib/transport'
import { Events } from '@shared/protocol/events'
import { Queries } from '@shared/protocol/queries'
import type { GlobalStats } from '@shared/types/stats'
import { useEffect, useState } from 'react'

export interface UseGlobalStatsResult {
  stats: GlobalStats | null
}

export function useGlobalStats(): UseGlobalStatsResult {
  const [stats, setStats] = useState<GlobalStats | null>(null)

  useEffect(() => {
    let acceptSnapshot = true
    const onUpdate = (...args: unknown[]) => {
      acceptSnapshot = false
      setStats(args[0] as GlobalStats)
    }
    // Subscribe before querying. A delayed startup snapshot must not replace
    // a newer pool sample after the engine restarts.
    transport.on(Events.StatsUpdated, onUpdate)
    void transport.invoke(Queries.GetStats).then(
      (data) => {
        if (acceptSnapshot) setStats(data as GlobalStats)
      },
      () => {
        /* the next live sample will refresh the view */
      }
    )
    return () => {
      acceptSnapshot = false
      transport.off(Events.StatsUpdated, onUpdate)
    }
  }, [])

  return { stats }
}
