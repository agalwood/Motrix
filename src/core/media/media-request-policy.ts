import { BridgeReceiverError } from '@core/bridge-receiver/errors'
import { urlMatchesHostPermissions } from '@core/plugin/hooks/eligibility'
import { admitHttpSource } from '@core/task/source-admission'

export interface MediaRequestPolicy {
  hostPermissions: readonly string[]
  expiresAt?: number
}

export function admitMediaRequest(
  url: string,
  policy: MediaRequestPolicy,
  now = Date.now()
): string {
  url = admitHttpSource(url)
  if (policy.expiresAt !== undefined && now >= policy.expiresAt) {
    throw new BridgeReceiverError(
      'auth-expired',
      'Resolved HLS input has expired'
    )
  }
  if (!urlMatchesHostPermissions(policy.hostPermissions, url)) {
    throw new BridgeReceiverError(
      'invalid-payload',
      'HLS URL is outside plugin host permissions'
    )
  }
  return url
}
