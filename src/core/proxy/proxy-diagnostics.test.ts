import { type AddressInfo, createServer } from 'node:net'
import { DirectResourceValidatorService } from '@core/task/direct-resource-validator'
import { DEFAULT_PROXY_SETTINGS } from '@shared/schemas/proxy-settings'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnoseConfiguredProxy } from './proxy-diagnostics'

afterEach(() => vi.restoreAllMocks())

describe('saved proxy diagnostics', () => {
  it('does not send a request when the proxy is disabled', async () => {
    const probe = vi.spyOn(DirectResourceValidatorService.prototype, 'probe')
    await expect(
      diagnoseConfiguredProxy(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({ status: 'disabled' })
    expect(probe).not.toHaveBeenCalled()
  })

  it.each(['http', 'socks5'] as const)(
    'separates %s negotiation from TCP reachability without returning credentials',
    async (protocol) => {
      const server = createServer((socket) => socket.destroy())
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject).listen(0, '127.0.0.1', resolve)
      })
      try {
        const { port } = server.address() as AddressInfo
        const probe = vi
          .spyOn(DirectResourceValidatorService.prototype, 'probe')
          .mockRejectedValue(new Error('upstream echoed a synthetic password'))
        await expect(
          diagnoseConfiguredProxy({
            ...DEFAULT_PROXY_SETTINGS,
            enabled: true,
            protocol,
            host: '127.0.0.1',
            port,
            user: 'synthetic-user',
            password: 'synthetic password',
            bypass: ['*'],
          })
        ).resolves.toEqual({ status: 'requestFailed', ipv4: true, ipv6: false })
        expect(probe).toHaveBeenCalledWith('https://example.com/', {
          proxy: new URL(
            `${protocol}://synthetic-user:synthetic%20password@127.0.0.1:${port}`
          ).href,
        })
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  )
})
