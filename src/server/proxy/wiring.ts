import type { EngineSupervisor } from '@core/engine/engine-supervisor'
import { createProxyApplier } from '@core/proxy/applier'
import type { ProxyBridgeManager } from '@core/proxy/proxy-bridge-manager'
import type { TrackerManager } from '@core/tracker/tracker-manager'

// The FFmpeg installer reads the update scope at install time. Only desktop
// needs an Electron session callback for Motrix updates.
export function createServerProxyApplier(
  engineSupervisor: EngineSupervisor,
  trackerManager: TrackerManager,
  proxyBridge: ProxyBridgeManager
) {
  return createProxyApplier({
    engineSupervisor,
    trackerManager,
    proxyBridge,
    // applyUpdateAppProxy intentionally omitted
  })
}
