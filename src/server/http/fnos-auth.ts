import type { ClientPairingCapabilities } from '@shared/schemas/operator-auth'
import type { FastifyInstance } from 'fastify'
import type { RemoteExtensionConfig } from '../bridge/remote-extension-config'
import {
  type FnosGatewayOptions,
  fnosIdentityDiagnostic,
  fnosPrincipal,
  isFnosListener,
} from '../platform/fnos/identity'
import { canDeliverGatewayExtensionPairingCode } from './extension-pairing-delivery'
import { registerNasAuth } from './nas-auth'

export interface FnosAuthOptions extends FnosGatewayOptions {
  clientListenerState?(): 'disabled' | 'unavailable' | 'listening'
}

export function registerFnosAuth(
  app: FastifyInstance,
  opts: FnosAuthOptions,
  clientPairing?: ClientPairingCapabilities,
  config?: RemoteExtensionConfig
) {
  return registerNasAuth(
    app,
    {
      mode: 'fnosGateway',
      now: opts.now,
      extensionPairingIssue(origin) {
        if (!clientPairing?.extension) {
          if (!clientPairing?.cli) return 'unsupported'
          return config?.status === 'invalid'
            ? 'invalidConfiguration'
            : 'disabled'
        }
        // The listener starts after HTTP and can restart independently.
        const state = opts.clientListenerState?.()
        if (state === 'disabled') return 'bridgeDisabled'
        if (state === 'unavailable') return 'listenerUnavailable'
        if (
          origin &&
          config?.status === 'enabled' &&
          !canDeliverGatewayExtensionPairingCode(config, origin)
        )
          return 'originMismatch'
        return undefined
      },
      isListener: (req) => isFnosListener(req, opts),
      authenticate(req) {
        const user = fnosPrincipal(req, opts)
        return user
          ? {
              platform: 'fnos',
              userId: String(user.uid),
              username: user.username,
              administrator: true,
            }
          : undefined
      },
      hasIdentity: (req) =>
        ['x-trim-userid', 'x-trim-isadmin', 'x-trim-username'].some(
          (key) => req.headers[key] !== undefined
        ),
      diagnostic: (req) => fnosIdentityDiagnostic(req, opts),
    },
    clientPairing
  )
}
