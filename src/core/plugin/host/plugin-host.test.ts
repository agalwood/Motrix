import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { migrate } from '@core/session/migrations'
import type { SupportedLocale } from '@shared/constants/locales'
import { ErrorCode } from '@shared/errors'
import { keypair, makeZip } from '@test-utils/moext'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCapabilityHost } from '../capabilities/app'
import { I18nCapabilityHost } from '../capabilities/i18n'
import type { CapabilityHost } from '../capabilities/interface'
import { LogCapabilityHost } from '../capabilities/log'
import { writeInstallRecord } from '../install/install-record'
import { OFFICIAL_ARCHIVE_FILENAME } from '../install/official-package'
import { PluginRegistry } from '../plugin-registry'
import { PluginStateStore } from '../state/plugin-state-store'
import { ActivationDispatcher } from './activation-dispatcher'
import { PluginHost, parsePluginIdleDisposeMs } from './plugin-host'

describe('parsePluginIdleDisposeMs', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['0', undefined],
    ['-1', undefined],
    ['invalid', undefined],
    ['1234', 1234],
  ])('maps %j to %j', (input, expected) => {
    expect(parsePluginIdleDisposeMs(input)).toBe(expected)
  })
})

function writeStubWorker(dir: string): string {
  const file = path.join(dir, 'StubWorker.cjs')
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    parentPort.postMessage({ type: 'ready' })
  } else if (msg.type === 'event' && msg.event === 'deactivate') {
    parentPort.postMessage({ type: 'event', event: 'deactivateComplete', ok: true })
  }
})
`
  )
  return file
}

function writeStubWorkerDelayedReady(dir: string): string {
  const file = path.join(dir, 'StubWorkerDelayedReady.cjs')
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    setTimeout(() => parentPort.postMessage({ type: 'ready' }), 50)
  } else if (msg.type === 'event' && msg.event === 'deactivate') {
    parentPort.postMessage({ type: 'event', event: 'deactivateComplete', ok: true })
  }
})
`
  )
  return file
}

function writeStubWorkerDeactivateError(dir: string): string {
  const file = path.join(dir, 'StubWorkerDeactivateError.cjs')
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    parentPort.postMessage({ type: 'ready' })
  } else if (msg.type === 'event' && msg.event === 'deactivate') {
    parentPort.postMessage({ type: 'event', event: 'deactivateComplete', ok: false, errorCode: 'plugin.runtime.fault' })
  }
})
`
  )
  return file
}

function writeStubWorkerDeactivateHang(dir: string): string {
  const file = path.join(dir, 'StubWorkerDeactivateHang.cjs')
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    parentPort.postMessage({ type: 'ready' })
  } else if (msg.type === 'event' && msg.event === 'deactivate') {
    // Never responds — simulates a hanging handler
  } else if (msg.type === 'event' && msg.event === 'shutdown') {
    process.exit(0)
  }
})
`
  )
  return file
}

function writeStubWorkerNeverReady(dir: string): string {
  const file = path.join(dir, 'StubWorkerNeverReady.cjs')
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'event' && msg.event === 'deactivate') {
    parentPort.postMessage({ type: 'event', event: 'deactivateComplete', ok: true })
  }
})
`
  )
  return file
}

function writeStubWorkerTimerActivity(dir: string, crash = false): string {
  const file = path.join(
    dir,
    crash ? 'StubWorkerTimerCrash.cjs' : 'StubWorkerTimerActivity.cjs'
  )
  writeFileSync(
    file,
    `
const { parentPort } = require('worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    parentPort.postMessage({ type: 'timer_activity', activeCount: 1 })
    parentPort.postMessage({ type: 'ready' })
    ${crash ? "setTimeout(() => { throw new Error('timer worker crash') }, 10)" : ''}
  } else if (msg.type === 'test_clear_timer') {
    parentPort.postMessage({ type: 'timer_activity', activeCount: 0 })
  } else if (msg.type === 'event' && msg.event === 'deactivate') {
    parentPort.postMessage({ type: 'timer_activity', activeCount: 0 })
    parentPort.postMessage({ type: 'event', event: 'deactivateComplete', ok: true })
  }
})
`
  )
  return file
}

function plantPlugin(
  parent: string,
  id: string,
  manifestOver: Record<string, unknown> = {}
): void {
  const dirPath = path.join(parent, id)
  mkdirSync(path.join(dirPath, 'dist'), { recursive: true })
  writeFileSync(
    path.join(dirPath, 'motrix-plugin.json'),
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: id,
      version: '1.0.0',
      description: 'd',
      categories: ['integration'],
      engines: { motrix: '>=2.0.0' },
      main: 'dist/plugin.js',
      permissions: [],
      activationEvents: ['onStartup'],
      contributes: {},
      ...manifestOver,
    })
  )
  writeFileSync(path.join(dirPath, 'dist', 'plugin.js'), 'export default {}')
}

describe('PluginHost', () => {
  let root: string
  let stateStore: PluginStateStore
  let registry: PluginRegistry
  let capHost: CapabilityHost
  let workerPath: string

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'mph-'))
    workerPath = writeStubWorker(root)
    const db = new Database(':memory:')
    migrate(db)
    stateStore = new PluginStateStore(db)
    plantPlugin(path.join(root, 'plugins'), 'alice.demo')
    plantPlugin(path.join(root, 'plugins'), 'bob.demo')
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const log = new LogCapabilityHost({
      pluginLogsDir: path.join(root, 'logs'),
    })
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const i18n = new I18nCapabilityHost({ hostLanguage: 'en-US' })
    // Cast: these tests only exercise Plan A surfaces; Plan B fields are unused.
    capHost = {
      createLog: (id: string) => log.create(id),
      getTail: (id: string, n: number) => log.getTail(id, n),
      appSnapshot: () => app.snapshot(),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr' as const,
        currentDict: {},
        fallbackDict: {},
      }),
      setLocale: (locale: SupportedLocale) => i18n.setLanguage(locale),
      onLocaleChange: (h: (lang: string) => void) => i18n.onChange(h),
      flush: () => log.flush(),
    } as unknown as CapabilityHost
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('records a missing entry bundle before worker construction and starts other plugins', async () => {
    rmSync(path.join(root, 'plugins', 'alice.demo', 'dist', 'plugin.js'))
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    try {
      await new ActivationDispatcher(registry, host).dispatch({
        kind: 'startup',
      })
      expect(stateStore.get('alice.demo')).toMatchObject({
        errorCount: 1,
        lastError: expect.stringContaining('plugin.runtime.activation_failed:'),
      })
      expect(
        capHost
          .getTail('alice.demo', 100)
          .filter((entry) => entry.level === 'error')
      ).toEqual([
        expect.objectContaining({
          source: 'host',
          msg: expect.stringContaining('ENOENT'),
        }),
      ])
      expect(host.isActive('bob.demo')).toBe(true)
    } finally {
      await host.shutdown()
    }
  })

  it('records coalesced activation failures exactly once', async () => {
    const failure = new Error('entry bundle is unreadable')
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      readBundleSource: async () => {
        throw failure
      },
    })
    try {
      await Promise.all([
        expect(host.activate('alice.demo')).rejects.toBe(failure),
        expect(host.activate('alice.demo')).rejects.toBe(failure),
      ])
      expect(stateStore.get('alice.demo')?.errorCount).toBe(1)
      expect(
        capHost
          .getTail('alice.demo', 100)
          .filter((entry) => entry.level === 'error')
      ).toHaveLength(1)
    } finally {
      await host.shutdown()
    }
  })

  it('does not report a cancelled activation or its late bundle failure as a runtime error', async () => {
    let rejectRead!: (reason: Error) => void
    const readBundleSource = vi.fn(
      () =>
        new Promise<string>((_, reject) => {
          rejectRead = reject
        })
    )
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      readBundleSource,
    })
    try {
      const rejected = expect(host.activate('alice.demo')).rejects.toThrow(
        'superseded'
      )
      await vi.waitFor(() => expect(readBundleSource).toHaveBeenCalled())
      await host.deactivate('alice.demo')
      rejectRead(new Error('late IO failure'))
      await rejected
      expect(stateStore.get('alice.demo')?.errorCount).toBe(0)
      expect(
        capHost
          .getTail('alice.demo', 100)
          .filter((entry) => entry.level === 'error')
      ).toEqual([])
    } finally {
      await host.shutdown()
    }
  })

  it.each(['electron', 'server'] as const)(
    'records missing-worker startup failures in persistent plugin logs (%s)',
    async (runtime) => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: path.join(root, 'missing-worker.cjs'),
        appVersion: '2.5.0',
        runtime,
        hostLanguage: 'en-US',
      })
      try {
        await expect(host.activate('alice.demo')).rejects.toThrow(
          'Cannot find module'
        )
        expect(stateStore.get('alice.demo')?.lastError).toMatch(
          /^plugin\.runtime\.worker_start_failed:/
        )
        expect(stateStore.get('alice.demo')?.errorCount).toBe(1)
        const entries = capHost.getTail('alice.demo', 10)
        expect(entries.filter((entry) => entry.level === 'error')).toHaveLength(
          1
        )
        expect(entries[0]).toMatchObject({
          level: 'error',
          source: 'host',
          msg: expect.stringContaining('plugin.runtime.worker_start_failed:'),
        })
        await host.shutdown()
        const restarted = new LogCapabilityHost({
          pluginLogsDir: path.join(root, 'logs'),
        })
        expect(restarted.getTail('alice.demo', 10)).toEqual(entries)
        await restarted.flush()
      } finally {
        await host.shutdown()
      }
    }
  )

  it('revokes a running guest without executing guest cleanup or changing user preference', async () => {
    let revoked = false
    vi.spyOn(registry, 'securityDecision').mockImplementation((id) =>
      revoked && id === 'alice.demo'
        ? { blocked: true, reason: 'malware', advisoryIds: ['MTX-TEST-1'] }
        : undefined
    )
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    const unavailable = vi.fn().mockResolvedValue(1)
    host.bindPluginUnavailable(unavailable)
    try {
      await host.activate('alice.demo')
      await host.activate('bob.demo')
      const bridge = host.bridgeFor('alice.demo')!
      const guestCleanup = vi.spyOn(bridge, 'runDeactivate')
      const checkReturnedResult = host.capturePolicyCheck('alice.demo')
      checkReturnedResult()
      const lease = host.acquirePolicyLease(
        'alice.demo',
        registry.policyGenerationFor('alice.demo')
      )
      revoked = true
      const stopping = host.enforceSecurityPolicy()
      expect(lease.signal.aborted).toBe(true)
      expect(checkReturnedResult).toThrow(
        expect.objectContaining({ code: ErrorCode.PluginSecurityBlocked })
      )
      expect(host.isActive('alice.demo')).toBe(false)
      await expect(host.activate('alice.demo')).rejects.toMatchObject({
        code: ErrorCode.PluginSecurityBlocked,
      })
      await stopping
      expect(guestCleanup).not.toHaveBeenCalled()
      expect(unavailable).toHaveBeenCalledWith(
        'alice.demo',
        'security_revoked',
        expect.any(Number)
      )
      expect(stateStore.get('alice.demo')?.enabled).toBe(true)
      expect(host.isQuiescent('alice.demo')).toBe(true)
      expect(host.isActive('bob.demo')).toBe(true)
      expect(
        registry.entries().find((entry) => entry.manifest.id === 'alice.demo')
          ?.enabled
      ).toBe(false)
      lease.release()
    } finally {
      await host.shutdown()
    }
  })

  it('does not reopen a revoked plugin when durable retention fails', async () => {
    vi.spyOn(registry, 'securityDecision').mockReturnValue({
      blocked: true,
      reason: 'vulnerability',
      advisoryIds: ['MTX-TEST-1'],
    })
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    host.bindPluginUnavailable(async () => {
      throw new Error('database unavailable')
    })
    try {
      await expect(host.enforceSecurityPolicy()).rejects.toThrow(
        'database unavailable'
      )
      await expect(host.activate('alice.demo')).rejects.toMatchObject({
        code: ErrorCode.PluginSecurityBlocked,
      })
      expect(() =>
        host.acquirePolicyLease(
          'alice.demo',
          registry.policyGenerationFor('alice.demo')
        )
      ).toThrow()
      expect(stateStore.get('alice.demo')?.enabled).toBe(true)
      await new ActivationDispatcher(registry, host).dispatch({
        kind: 'startup',
      })
      expect(host.activeIds()).toEqual([])
    } finally {
      await host.shutdown()
    }
  })

  it('activates a plugin and marks it active', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    expect(host.isActive('alice.demo')).toBe(true)
    // Both persisted row and in-memory cache must agree on status='active'.
    expect(stateStore.get('alice.demo')?.status).toBe('active')
    expect(registry.get('alice.demo')?.state.status).toBe('active')
    await host.shutdown()
  })

  it('uses an injected bundle reader for a community plugin', async () => {
    const readBundleSource = vi.fn(async () => 'export default {}')
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      readBundleSource,
    })

    await host.activate('alice.demo')

    expect(readBundleSource).toHaveBeenCalledWith(
      path.join(root, 'plugins', 'alice.demo', 'dist', 'plugin.js')
    )
    await host.shutdown()
  })

  it('throws PluginActivationCapExceeded when over soft cap', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      maxActivePlugins: 1,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    await expect(host.activate('bob.demo')).rejects.toThrow(/active plugin cap/)
    await host.shutdown()
  })

  it('rejects manifest.main escaping the plugin dir during discovery', async () => {
    plantPlugin(path.join(root, 'plugins'), 'evil.demo', {
      main: '../../escape.js',
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    expect(registry.get('evil.demo')).toBeUndefined()
    expect(registry.loadErrors()).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/main_escapes_dir/),
      }),
    ])
    await expect(host.activate('evil.demo')).rejects.toThrow(/unknown plugin/)
    await host.shutdown()
  })

  it('fails closed when executable bytes change after discovery', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    writeFileSync(
      path.join(root, 'plugins', 'alice.demo', 'dist', 'plugin.js'),
      'export default { tampered: true }'
    )

    await expect(host.activate('alice.demo')).rejects.toThrow(
      'plugin.runtime.executable_identity_changed'
    )
    expect(host.isActive('alice.demo')).toBe(false)
    await host.shutdown()
  })

  it('shutdown deactivates all active plugins', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    await host.activate('bob.demo')
    expect(host.activeIds().sort()).toEqual(['alice.demo', 'bob.demo'])
    await host.shutdown()
    expect(host.activeIds()).toEqual([])
  })

  it('activate is idempotent on already-active plugin', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    await host.activate('alice.demo')
    expect(host.activeIds()).toEqual(['alice.demo'])
    await host.shutdown()
  })

  it('does not publish a plugin as active before worker ready', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: writeStubWorkerDelayedReady(root),
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    const activation = host.activate('alice.demo')
    await vi.waitFor(() => expect(host.isQuiescent('alice.demo')).toBe(false))
    expect(host.isActive('alice.demo')).toBe(false)
    await activation
    expect(host.isActive('alice.demo')).toBe(true)
    await host.shutdown()
  })

  it('fails activation when a declared Hook was not registered', async () => {
    plantPlugin(path.join(root, 'plugins'), 'alice.hooks', {
      contributes: { hooks: { beforeCreate: { role: 'enrich' } } },
      hostPermissions: ['https://example.test/*'],
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    await expect(host.activate('alice.hooks')).rejects.toThrow(
      'plugin.hook.not_registered'
    )
    expect(host.isActive('alice.hooks')).toBe(false)
    await host.shutdown()
  })

  it('coalesces concurrent activations of the same plugin', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    // doActivate calls registry.get exactly once at its top. Two overlapping
    // activations must share a single doActivate run (one worker spawn), not
    // race past the active-map guard and both spawn — which would orphan the
    // first bridge when the second active.set() overwrote it.
    const getSpy = vi.spyOn(registry, 'get')
    await Promise.all([
      host.activate('alice.demo'),
      host.activate('alice.demo'),
    ])
    const getCallsForAlice = getSpy.mock.calls.filter(
      (c) => c[0] === 'alice.demo'
    ).length
    expect(getCallsForAlice).toBe(1)
    expect(host.activeIds()).toEqual(['alice.demo'])
    getSpy.mockRestore()
    await host.shutdown()
  })

  it.each(['missing worker', 'worker crash', 'worker fatal'])(
    'preserves the activation failure for coalesced callers: %s',
    async (failure) => {
      const failedWorkerPath = path.join(root, 'FailedWorker.cjs')
      const message =
        failure === 'missing worker'
          ? `Cannot find module '${failedWorkerPath}'`
          : 'plugin activation failed'
      if (failure === 'worker crash') {
        writeFileSync(failedWorkerPath, `throw new Error('${message}')`)
      } else if (failure === 'worker fatal') {
        writeFileSync(
          failedWorkerPath,
          `const { parentPort } = require('node:worker_threads')
parentPort.on('message', (msg) => {
  if (msg.type === 'init') {
    parentPort.postMessage({ type: 'fatal', code: 'plugin.bundle.parse_error', message: '${message}' })
  }
})`
        )
      }
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: failedWorkerPath,
        deactivateBudgetMs: 20,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })

      try {
        await Promise.all([
          expect(host.activate('alice.demo')).rejects.toMatchObject({
            code: ErrorCode.PluginRuntimeFault,
            message,
          }),
          expect(host.activate('alice.demo')).rejects.toMatchObject({
            code: ErrorCode.PluginRuntimeFault,
            message,
          }),
        ])
        await host.deactivate('alice.demo')
        expect(host.isQuiescent('alice.demo')).toBe(true)
        expect(host.workerFor('alice.demo')).toBeUndefined()
      } finally {
        await host.shutdown()
      }
    }
  )

  it('cancels activation blocked on bundle read without a late worker', async () => {
    let markReadStarted!: () => void
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve
    })
    let releaseRead!: (source: string) => void
    const blockedRead = new Promise<string>((resolve) => {
      releaseRead = resolve
    })
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      readBundleSource: () => {
        markReadStarted()
        return blockedRead
      },
    })

    const activation = host.activate('alice.demo')
    const activationRejected = expect(activation).rejects.toThrow(
      /plugin\.activation\.superseded/
    )
    await readStarted
    await host.deactivate('alice.demo')
    await activationRejected

    expect(host.isQuiescent('alice.demo')).toBe(true)
    expect(host.bridgeFor('alice.demo')).toBeUndefined()
    expect(host.workerFor('alice.demo')).toBeUndefined()

    // Completing the underlying filesystem operation after deactivate() has
    // returned must not resume the superseded activation continuation.
    releaseRead('export default {}')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.isQuiescent('alice.demo')).toBe(true)
    expect(host.workerFor('alice.demo')).toBeUndefined()
    await host.shutdown()
  })

  it('deactivate terminates a not-ready worker and rejects replacement activation', async () => {
    const neverReadyWorker = writeStubWorkerNeverReady(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: neverReadyWorker,
      activationTimeoutMs: 10_000,
      deactivateBudgetMs: 200,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    const activation = host.activate('alice.demo')
    const activationRejected = expect(activation).rejects.toThrow(
      /plugin\.activation\.superseded/
    )
    await vi.waitFor(() => expect(host.workerFor('alice.demo')).toBeDefined())
    const oldWorker = host.workerFor('alice.demo')!
    const terminate = vi.spyOn(oldWorker, 'terminate')

    const deactivation = host.deactivate('alice.demo')
    await expect(host.activate('alice.demo')).rejects.toThrow(
      /plugin\.activation\.superseded/
    )
    await deactivation
    await activationRejected

    expect(terminate).toHaveBeenCalledOnce()
    expect(host.isQuiescent('alice.demo')).toBe(true)
    expect(host.isActive('alice.demo')).toBe(false)
    expect(host.allActive()).toEqual([])
    expect(host.bridgeFor('alice.demo')).toBeUndefined()
    expect(host.workerFor('alice.demo')).toBeUndefined()
    await host.shutdown()
  })

  it('invokeCommand rejects with not_available when plugin is inactive', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await expect(
      host.invokeCommand('alice.demo', 'alice.demo.run', {})
    ).rejects.toMatchObject({ message: 'plugin.command.not_available' })
    await host.shutdown()
  })

  it('invokeCommand refreshes lastActivityAt on the active plugin', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    // Stub worker does not respond to executeCommand, so this call would hang
    // forever. We assert only that the active map entry persists — i.e. the
    // pre-check + bridge dispatch happen synchronously without throwing.
    // The actual round-trip is covered by the bridge-level callPlugin tests.
    void host.invokeCommand('alice.demo', 'alice.demo.run', {}).catch(() => {})
    expect(host.isActive('alice.demo')).toBe(true)
    await host.shutdown()
  })

  it('applies a host-selected command budget without changing the default for other commands', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    try {
      await host.activate('alice.demo')
      const bridge = host.allActive()[0].bridge
      const call = vi
        .spyOn(bridge, 'callPlugin')
        .mockResolvedValue({ ok: true })
      await host.invokeCommand(
        'alice.demo',
        'alice.demo.resolve',
        {},
        { timeoutMs: 35_000 }
      )
      expect(call).toHaveBeenLastCalledWith('alice.demo.resolve', {}, 35_000)
      await host.invokeCommand('alice.demo', 'alice.demo.preview', {})
      expect(call).toHaveBeenLastCalledWith('alice.demo.preview', {})
    } finally {
      await host.shutdown()
    }
  })

  it('allows a resolver to finish after ten seconds and still enforces its selected deadline', async () => {
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    try {
      await host.activate('alice.demo')
      vi.useFakeTimers()
      const resolve = host.invokeCommand(
        'alice.demo',
        'alice.demo.resolve',
        {},
        { timeoutMs: 35_000 }
      )
      const rejected = expect(resolve).rejects.toThrow(
        'timed out after 35000ms'
      )
      let settled = false
      void resolve
        .finally(() => {
          settled = true
        })
        .catch(() => {})
      await vi.advanceTimersByTimeAsync(30_000)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(5_000)
      await rejected
      expect(settled).toBe(true)
    } finally {
      vi.useRealTimers()
      await host.shutdown()
    }
  })

  // -------------------------------------------------------------------------
  // M5 — idle disposal (spec §7 L2149)
  // -------------------------------------------------------------------------
  describe('idle disposal', () => {
    it('default idleDisposeMs is 5 minutes when no override', () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      expect(host.idleDisposeMsForTest).toBe(5 * 60_000)
      host.shutdown()
    })

    it('opts.idleDisposeMs overrides the default', () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 1234,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      expect(host.idleDisposeMsForTest).toBe(1234)
      host.shutdown()
    })

    it('disposes an Active plugin once idleDisposeMs has elapsed', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 50,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')
      expect(host.isActive('alice.demo')).toBe(true)
      await new Promise((r) => setTimeout(r, 80))
      host.__sweepIdleForTest()
      // Deactivate is async; let it settle.
      await new Promise((r) => setTimeout(r, 50))
      expect(host.isActive('alice.demo')).toBe(false)
      await host.shutdown()
    })

    it('lets Hook demand wait for overlapping idle teardown and reactivate', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 1,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      const dispatcher = new ActivationDispatcher(registry, host)
      await host.activate('alice.demo')
      await new Promise((resolve) => setTimeout(resolve, 5))

      host.__sweepIdleForTest()
      expect(host.isActive('alice.demo')).toBe(false)

      await expect(
        dispatcher.activateForHook('alice.demo', 'beforeCreate')
      ).resolves.toBeUndefined()
      expect(host.isActive('alice.demo')).toBe(true)
      await host.shutdown()
    })

    it('does NOT dispose a recently active plugin', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 60_000,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')
      host.__sweepIdleForTest()
      expect(host.isActive('alice.demo')).toBe(true)
      await host.shutdown()
    })

    it('does not idle-dispose a plugin with an in-flight lane entry', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 1,
        deactivateBudgetMs: 50,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')
      void host
        .invokeCommand('alice.demo', 'alice.demo.run', {})
        .catch(() => {})
      await vi.waitFor(() =>
        expect(host.laneState('alice.demo').running).toBe(1)
      )
      await new Promise((resolve) => setTimeout(resolve, 5))
      host.__sweepIdleForTest()

      expect(host.isActive('alice.demo')).toBe(true)
      await host.shutdown()
    })

    it('does not idle-dispose a plugin with a background capability operation', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        idleDisposeMs: 1,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')
      const bridge = host.bridgeFor('alice.demo')
      expect(bridge).toBeDefined()
      vi.spyOn(
        bridge as NonNullable<typeof bridge>,
        'hasInFlightOperations'
      ).mockReturnValue(true)

      await new Promise((resolve) => setTimeout(resolve, 5))
      host.__sweepIdleForTest()

      expect(host.isActive('alice.demo')).toBe(true)
      await host.shutdown()
    })

    it('does not idle-dispose while a worker timer is active, then disposes after clear', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: writeStubWorkerTimerActivity(root),
        idleDisposeMs: 1,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')
      await new Promise((resolve) => setTimeout(resolve, 5))
      host.__sweepIdleForTest()
      expect(host.isActive('alice.demo')).toBe(true)

      host.bridgeFor('alice.demo')?.getWorker().postMessage({
        type: 'test_clear_timer',
      })
      // Timer activity arrives asynchronously and resets the idle clock.
      // Keep sweeping until the cleared timer has also become idle.
      await vi.waitFor(() => {
        host.__sweepIdleForTest()
        expect(host.isActive('alice.demo')).toBe(false)
      })
      await host.shutdown()
    })

    it('clears timer ownership when the worker crashes', async () => {
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: writeStubWorkerTimerActivity(root, true),
        idleDisposeMs: 1,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
      })
      await host.activate('alice.demo')

      await vi.waitFor(() => expect(host.isActive('alice.demo')).toBe(false))
      expect(host.activeMeta()).toEqual([])
      await host.shutdown()
    })
  })
})

describe('PluginHost.deactivate — lifecycle wiring', () => {
  let root: string
  let stateStore: PluginStateStore
  let registry: PluginRegistry
  let capHost: CapabilityHost

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'mph-lifecycle-'))
    const db = new Database(':memory:')
    migrate(db)
    stateStore = new PluginStateStore(db)
    plantPlugin(path.join(root, 'plugins'), 'alice.demo')
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const log = new LogCapabilityHost({
      pluginLogsDir: path.join(root, 'logs'),
    })
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const i18n = new I18nCapabilityHost({ hostLanguage: 'en-US' })
    capHost = {
      createLog: (id: string) => log.create(id),
      getTail: (id: string, n: number) => log.getTail(id, n),
      appSnapshot: () => app.snapshot(),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr' as const,
        currentDict: {},
        fallbackDict: {},
      }),
      setLocale: (locale: SupportedLocale) => i18n.setLanguage(locale),
      onLocaleChange: (h: (lang: string) => void) => i18n.onChange(h),
      flush: () => log.flush(),
    } as unknown as CapabilityHost
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('deactivate completes cleanly when worker responds ok', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    expect(host.isActive('alice.demo')).toBe(true)
    await host.deactivate('alice.demo')
    expect(host.isActive('alice.demo')).toBe(false)
  })

  it('falls back to direct worker termination when bridge disposal fails', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    const bridge = host.bridgeFor('alice.demo')!
    const worker = bridge.getWorker()
    const realTerminate = worker.terminate.bind(worker)
    const dispose = vi.spyOn(bridge, 'dispose')
    const terminate = vi
      .spyOn(worker, 'terminate')
      .mockRejectedValueOnce(new Error('dispose terminate failed'))
      .mockImplementation(realTerminate)

    await host.deactivate('alice.demo')

    expect(dispose).toHaveBeenCalledOnce()
    expect(terminate).toHaveBeenCalledTimes(2)
    expect(host.isQuiescent('alice.demo')).toBe(true)
    expect(stateStore.get('alice.demo')?.status).toBe('inactive')
  })

  it('does not cache a rejected teardown and retries the terminate backstop', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    const bridge = host.bridgeFor('alice.demo')!
    const worker = bridge.getWorker()
    const realTerminate = worker.terminate.bind(worker)
    const dispose = vi.spyOn(bridge, 'dispose')
    const terminate = vi
      .spyOn(worker, 'terminate')
      .mockRejectedValueOnce(new Error('dispose terminate failed'))
      .mockRejectedValueOnce(new Error('terminate failed'))
      .mockImplementation(realTerminate)

    await expect(host.deactivate('alice.demo')).rejects.toThrow(
      'terminate failed'
    )
    expect(host.isQuiescent('alice.demo')).toBe(false)

    await host.deactivate('alice.demo')

    expect(dispose).toHaveBeenCalledOnce()
    expect(terminate).toHaveBeenCalledTimes(3)
    expect(host.isQuiescent('alice.demo')).toBe(true)
    expect(stateStore.get('alice.demo')?.status).toBe('inactive')
  })

  it('deactivate completes (with logged warning) when worker reports error', async () => {
    const workerPath = writeStubWorkerDeactivateError(root)
    const warnMessages: string[] = []
    const log = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (msg: string) => {
        warnMessages.push(msg)
      },
      error: () => {},
      fatal: () => {},
    }
    const hostWithWarnLog = {
      ...capHost,
      createLog: () => log,
    } as unknown as CapabilityHost
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: hostWithWarnLog,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    await host.deactivate('alice.demo')
    expect(host.isActive('alice.demo')).toBe(false)
    expect(warnMessages.some((m) => m.includes('deactivate'))).toBe(true)
  })

  it('deactivate completes (with logged warning) when worker handler hangs past budget', async () => {
    const workerPath = writeStubWorkerDeactivateHang(root)
    const warnMessages: string[] = []
    const log = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (msg: string) => {
        warnMessages.push(msg)
      },
      error: () => {},
      fatal: () => {},
    }
    const hostWithWarnLog = {
      ...capHost,
      createLog: () => log,
    } as unknown as CapabilityHost
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: hostWithWarnLog,
      workerScriptPath: workerPath,
      deactivateBudgetMs: 150, // short budget for test speed
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    const start = Date.now()
    await host.deactivate('alice.demo')
    const elapsed = Date.now() - start
    expect(host.isActive('alice.demo')).toBe(false)
    // Timeout fired after ~150ms
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(warnMessages.some((m) => m.includes('deactivate'))).toBe(true)
  }, 5_000)

  it('deactivate is a no-op for unknown pluginId', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    // Should not throw
    await host.deactivate('nonexistent.plugin')
    expect(host.activeIds()).toEqual([])
  })

  it('deactivate syncs in-memory state.status with stateStore', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    await host.deactivate('alice.demo')
    // After deactivate, both the persisted row and the in-memory cache
    // must agree on status='inactive' — otherwise downstream readers
    // (Queries.ListPlugins, ActivationDispatcher, CrossPluginInvoker) see
    // a stale value.
    expect(stateStore.get('alice.demo')?.status).toBe('inactive')
    expect(registry.get('alice.demo')?.state.status).toBe('inactive')
  })

  it('disable syncs in-memory state.enabled with stateStore', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    // Disable without activating — covers the circuit-breaker path.
    await host.disable('alice.demo', 'circuit tripped')
    expect(stateStore.get('alice.demo')?.enabled).toBe(false)
    // BUG: PluginHost.activate() gates on indexed.state.enabled, so the
    // in-memory cache must reflect the disable.
    expect(registry.get('alice.demo')?.state.enabled).toBe(false)
    expect(registry.get('alice.demo')?.state.status).toBe('disabled')
  })

  it('terminalizes post deliveries after reversible disable publishes', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    const unavailable = vi.fn(async () => {
      expect(registry.get('alice.demo')?.state.enabled).toBe(false)
      return 1
    })
    host.bindPluginUnavailable(unavailable)

    await host.disable('alice.demo', 'circuit tripped', 'quarantined')

    expect(unavailable).toHaveBeenCalledWith(
      'alice.demo',
      'quarantined',
      expect.any(Number)
    )
    expect(registry.get('alice.demo')?.state.enabled).toBe(false)
  })

  it('restores the prior policy when disable retention fails', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    const failure = new Error('retention unavailable')
    host.bindPluginUnavailable(async () => Promise.reject(failure))

    await expect(
      host.disable('alice.demo', 'circuit tripped', 'quarantined')
    ).rejects.toBe(failure)

    expect(stateStore.get('alice.demo')?.enabled).toBe(true)
    expect(registry.get('alice.demo')?.state.enabled).toBe(true)
  })

  it('closes admission until a policy mutation publishes a new generation', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    await host.activate('alice.demo')
    const generation = registry.policyGenerationFor('alice.demo')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const mutation = host.applyPolicyMutation('alice.demo', async () => {
      await gate
    })
    await vi.waitFor(() => expect(host.isActive('alice.demo')).toBe(false))

    await expect(host.activate('alice.demo')).rejects.toThrow(
      'plugin.runtime.admission_closed'
    )
    release()
    await mutation
    expect(registry.policyGenerationFor('alice.demo')).toBe(generation + 1)
    await host.activate('alice.demo')
    expect(host.isActive('alice.demo')).toBe(true)
    await host.shutdown()
  })

  it('aborts every live policy lease as soon as mutation admission closes', async () => {
    const workerPath = writeStubWorker(root)
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    const lease = host.acquirePolicyLease(
      'alice.demo',
      registry.policyGenerationFor('alice.demo')
    )
    let releaseMutation!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseMutation = resolve
    })

    const mutation = host.applyPolicyMutation('alice.demo', () => gate)

    expect(lease.signal.aborted).toBe(true)
    lease.release()
    releaseMutation()
    await mutation
    await host.shutdown()
  })
})

describe('PluginHost Hook lane context', () => {
  it('installs, invokes, and clears each context within one FIFO lane entry', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mph-hook-context-'))
    const db = new Database(':memory:')
    migrate(db)
    const stateStore = new PluginStateStore(db)
    plantPlugin(path.join(root, 'plugins'), 'alice.demo')
    const registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const capHost = {
      createLog: () => ({ warn: vi.fn() }),
      appSnapshot: () => ({}),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr',
        currentDict: {},
        fallbackDict: {},
      }),
      onLocaleChange: () => () => undefined,
      lifecycle: { runDeactivate: vi.fn() },
      flush: vi.fn(),
    } as unknown as CapabilityHost
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: writeStubWorker(root),
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })
    try {
      await host.activate('alice.demo')
      const bridge = host.bridgeFor('alice.demo')
      if (!bridge) throw new Error('bridge missing')
      const events: string[] = []
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      vi.spyOn(bridge, 'setHookContext').mockImplementation((context) => {
        events.push(`set:${context.taskId}`)
      })
      vi.spyOn(bridge, 'clearHookContext').mockImplementation(() => {
        events.push('clear')
      })
      vi.spyOn(bridge, 'callHook').mockImplementation(async (_hook, taskId) => {
        events.push(`call:${taskId}`)
        if (taskId === 'task-1') await firstGate
        return {
          schemaVersion: 1,
          contextPatches: [],
          metadataOperations: [],
        }
      })
      const argsFor = (taskId: string) => ({
        taskId,
        signal: new AbortController().signal,
        timeoutMs: 1_000,
        context: { fsTaskHost: {} as never, taskId },
      })

      const first = host.invokeHook(
        'alice.demo',
        'beforeCreate',
        argsFor('task-1')
      )
      await vi.waitFor(() =>
        expect(events).toEqual(['set:task-1', 'call:task-1'])
      )
      const second = host.invokeHook(
        'alice.demo',
        'beforeCreate',
        argsFor('task-2')
      )
      await Promise.resolve()
      expect(events).toEqual(['set:task-1', 'call:task-1'])

      releaseFirst()
      await Promise.all([first, second])
      expect(events).toEqual([
        'set:task-1',
        'call:task-1',
        'clear',
        'set:task-2',
        'call:task-2',
        'clear',
      ])
    } finally {
      await host.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('PluginHost locale change propagation', () => {
  let root: string
  let stateStore: PluginStateStore
  let registry: PluginRegistry
  let workerPath: string

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'mph-locale-'))
    workerPath = writeStubWorker(root)
    const db = new Database(':memory:')
    migrate(db)
    stateStore = new PluginStateStore(db)
    for (const [pluginId, displayName, greeting] of [
      ['alice.demo', 'Alice Demo', '你好'],
      ['bob.demo', 'Bob Demo', '你好 Bob'],
    ] as const) {
      const pluginDir = path.join(root, 'plugins', pluginId)
      plantPlugin(path.join(root, 'plugins'), pluginId, {
        name: '%name%',
        description: '%description%',
        l10n: 'l10n',
      })
      mkdirSync(path.join(pluginDir, 'l10n'), { recursive: true })
      writeFileSync(
        path.join(pluginDir, 'l10n', 'en-US.json'),
        JSON.stringify({
          name: displayName,
          description: 'English description',
          greeting: 'Hello',
        })
      )
      writeFileSync(
        path.join(pluginDir, 'l10n', 'zh-CN.json'),
        JSON.stringify({
          name: `${displayName} ZH`,
          description: 'Chinese description',
          greeting,
        })
      )
    }
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('continues locale fan-out when one active bridge throws', async () => {
    const pluginLog = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    }
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const i18n = new I18nCapabilityHost({ hostLanguage: 'en-US' })
    const capHost = {
      createLog: () => pluginLog,
      getTail: () => [],
      appSnapshot: () => ({ ...app.snapshot(), locale: i18n.language }),
      i18nSnapshot: (pluginId: string) => ({
        language: i18n.language,
        dir: i18n.direction,
        ...registry.getLocaleDictionaries(pluginId),
      }),
      setLocale: (locale: SupportedLocale) => i18n.setLanguage(locale),
      onLocaleChange: (h: (lang: string) => void) => i18n.onChange(h),
      flush: async () => {},
    } as unknown as CapabilityHost

    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    await host.activate('alice.demo')
    await host.activate('bob.demo')

    const aliceBridge = host.bridgeFor('alice.demo')
    const bobBridge = host.bridgeFor('bob.demo')
    if (!aliceBridge || !bobBridge) throw new Error('bridge not found')
    const aliceSpy = vi
      .spyOn(aliceBridge, 'postLocaleChange')
      .mockImplementation(() => {
        throw new Error('worker unavailable')
      })
    const bobSpy = vi.spyOn(bobBridge, 'postLocaleChange')

    await expect(
      registry.setHostLanguageTransaction('zh-CN', {
        commitHostLocale: () => capHost.setLocale('zh-CN'),
        rollbackHostLocale: (previousLanguage) =>
          capHost.setLocale(previousLanguage),
      })
    ).resolves.toBe(true)

    expect(aliceSpy).toHaveBeenCalledTimes(1)
    expect(bobSpy).toHaveBeenCalledTimes(1)
    expect(bobSpy).toHaveBeenCalledWith(
      'zh-CN',
      'ltr',
      expect.objectContaining({ greeting: '你好 Bob' })
    )
    expect(pluginLog.warn).toHaveBeenCalledWith(
      'plugin locale broadcast failed',
      { error: 'worker unavailable' }
    )

    await host.shutdown()
  })

  it('shutdown unsubscribes from locale changes', async () => {
    const unsubscribe = vi.fn()
    const log = new LogCapabilityHost({
      pluginLogsDir: path.join(root, 'logs'),
    })
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const capHost = {
      createLog: (id: string) => log.create(id),
      getTail: (id: string, n: number) => log.getTail(id, n),
      appSnapshot: () => app.snapshot(),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr' as const,
        currentDict: {},
        fallbackDict: {},
      }),
      setLocale: () => {},
      onLocaleChange: (_h: (lang: string) => void) => unsubscribe,
      flush: () => log.flush(),
    } as unknown as CapabilityHost

    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    await host.shutdown()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// PluginHost.activate — ffmpeg snapshot (Task 6)
// ---------------------------------------------------------------------------
describe('PluginHost.activate — ffmpeg snapshot', () => {
  let root: string
  let stateStore: PluginStateStore
  let registry: PluginRegistry
  let capHost: CapabilityHost
  let workerPath: string

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'mph-ffmpeg-'))
    workerPath = writeStubWorker(root)
    const db = new Database(':memory:')
    migrate(db)
    stateStore = new PluginStateStore(db)
    const log = new LogCapabilityHost({
      pluginLogsDir: path.join(root, 'logs'),
    })
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const i18n = new I18nCapabilityHost({ hostLanguage: 'en-US' })
    capHost = {
      createLog: (id: string) => log.create(id),
      getTail: (id: string, n: number) => log.getTail(id, n),
      appSnapshot: () => app.snapshot(),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr' as const,
        currentDict: {},
        fallbackDict: {},
      }),
      setLocale: (locale: SupportedLocale) => i18n.setLanguage(locale),
      onLocaleChange: (h: (lang: string) => void) => i18n.onChange(h),
      flush: () => log.flush(),
    } as unknown as CapabilityHost
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('does not invent a missing ffmpeg result when no detector is configured', async () => {
    plantPlugin(path.join(root, 'plugins'), 'req.legacy', {
      permissions: ['ffmpeg'],
      engines: { motrix: '>=2.0.0', ffmpeg: '>=99.0' },
    })
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
    })

    await expect(host.activate('req.legacy')).resolves.toBeUndefined()
    expect(host.getFfmpegAdvertised('req.legacy')).toBe(true)
    await host.shutdown()
  })

  it('required dependencies are checked again on enable and activation', async () => {
    plantPlugin(path.join(root, 'plugins'), 'req.miss', {
      permissions: ['ffmpeg'],
    })
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    let available = false
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      ffmpegDetect: async () => ({ available, version: '7.1' }),
    })
    stateStore.setEnabled('req.miss', false)
    registry.refreshState('req.miss')
    await expect(host.enable('req.miss')).rejects.toMatchObject({
      code: ErrorCode.PluginCapabilityUnavailable,
      message: 'plugin.runtime.ffmpegUnavailable',
    })
    expect(stateStore.get('req.miss')?.enabled).toBe(false)
    expect(host.isActive('req.miss')).toBe(false)
    stateStore.setEnabled('req.miss', true)
    registry.refreshState('req.miss')
    await expect(host.activate('req.miss')).rejects.toMatchObject({
      message: 'plugin.runtime.ffmpegUnavailable',
    })
    expect(host.isActive('req.miss')).toBe(false)
    expect(stateStore.get('req.miss')?.lastError).toContain(
      'plugin.runtime.ffmpegUnavailable'
    )
    available = true
    await expect(host.enable('req.miss')).resolves.toBeUndefined()
    expect(host.isActive('req.miss')).toBe(false)
    await host.activate('req.miss')
    expect(host.isActive('req.miss')).toBe(true)
    await host.enable('req.miss')
    expect(stateStore.get('req.miss')?.status).toBe('active')
    await host.shutdown()
  })

  it.each(['disable', 'upgrade', 'uninstall', 'shutdown'] as const)(
    'does not reopen a plugin after %s supersedes runtime detection',
    async (mutation) => {
      plantPlugin(path.join(root, 'plugins'), 'req.race', {
        permissions: ['ffmpeg'],
      })
      registry = new PluginRegistry({
        pluginsDir: path.join(root, 'plugins'),
        builtinDir: path.join(root, 'builtin'),
        stateStore,
        hostVersion: '2.5.0',
      })
      await registry.discover()
      stateStore.setEnabled('req.race', false)
      registry.refreshState('req.race')
      let finish!: (result: { available: boolean; version: string }) => void
      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
        ffmpegDetect: () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      })
      const enabling = host.enable('req.race')
      const result = enabling.catch((error) => error)
      if (mutation === 'disable') {
        await host.disable('req.race', 'plugin.user_disabled', 'disabled', {
          recordError: false,
        })
      } else if (mutation === 'shutdown') {
        await host.shutdown()
      } else {
        if (mutation === 'uninstall')
          rmSync(path.join(root, 'plugins', 'req.race'), { recursive: true })
        else
          plantPlugin(path.join(root, 'plugins'), 'req.race', {
            permissions: ['ffmpeg'],
            version: '2.0.0',
          })
        await registry.discover()
      }
      finish({ available: true, version: '8.0' })
      expect(await result).toMatchObject({ code: ErrorCode.PluginRuntimeFault })
      expect(stateStore.get('req.race')?.enabled).toBe(false)
      await host.shutdown()
    }
  )

  it('required + version below range → reports an incompatible runtime', async () => {
    plantPlugin(path.join(root, 'plugins'), 'req.below', {
      permissions: ['ffmpeg'],
      engines: { motrix: '>=2.0.0', ffmpeg: '>=4.4' },
    })
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      ffmpegDetect: async () => ({
        available: true,
        version: '3.4.2',
        binaryPath: '/x',
      }),
    })
    await expect(host.activate('req.below')).rejects.toMatchObject({
      message: 'plugin.runtime.ffmpegIncompatible',
    })
    await host.shutdown()
  })

  it('optional + missing → activate succeeds; getFfmpegAdvertised === false', async () => {
    plantPlugin(path.join(root, 'plugins'), 'opt.miss', {
      optionalPermissions: ['ffmpeg'],
    })
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      ffmpegDetect: async () => ({ available: false }),
    })
    await host.activate('opt.miss')
    expect(host.isActive('opt.miss')).toBe(true)
    expect(host.getFfmpegAdvertised('opt.miss')).toBe(false)
    await host.shutdown()
  })

  it('required + satisfies → activate succeeds; getFfmpegAdvertised === true', async () => {
    plantPlugin(path.join(root, 'plugins'), 'req.ok', {
      permissions: ['ffmpeg'],
      engines: { motrix: '>=2.0.0', ffmpeg: '>=4.4' },
    })
    registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir: path.join(root, 'builtin'),
      stateStore,
      hostVersion: '2.5.0',
    })
    await registry.discover()
    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      ffmpegDetect: async () => ({
        available: true,
        version: '6.0.1',
        binaryPath: '/x',
      }),
    })
    await host.activate('req.ok')
    expect(host.getFfmpegAdvertised('req.ok')).toBe(true)
    await host.shutdown()
  })
})

// ---------------------------------------------------------------------------
// Task 6 — Firefox packed-XPI read path (2026-07-18 design §4): a builtin
// hot-update overlay's EXECUTED CODE must come from the signature-verified
// bundle.moext, never the separately-tamperable extracted tree. Plants a
// tree whose dist/plugin.js diverges from the bundle's dist/plugin.js entry
// — the scenario a userData-write attacker (or plain corruption) produces —
// and asserts the worker receives the BUNDLE's code.
// ---------------------------------------------------------------------------
describe('PluginHost.activate — builtin overlay bundle read path', () => {
  let root: string
  let stateStore: PluginStateStore
  let capHost: CapabilityHost
  let workerPath: string

  const OVERLAY_ID = 'motrix.overlay-demo'

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'mph-overlay-'))
    workerPath = writeStubWorker(root)
    const db = new Database(':memory:')
    migrate(db)
    stateStore = new PluginStateStore(db)
    const log = new LogCapabilityHost({
      pluginLogsDir: path.join(root, 'logs'),
    })
    const app = new AppCapabilityHost({
      appVersion: '2.5.0',
      platform: 'linux',
      runtime: 'server',
      locale: 'en-US',
      arch: 'x64',
    })
    const i18n = new I18nCapabilityHost({ hostLanguage: 'en-US' })
    capHost = {
      createLog: (id: string) => log.create(id),
      getTail: (id: string, n: number) => log.getTail(id, n),
      appSnapshot: () => app.snapshot(),
      i18nSnapshot: () => ({
        language: 'en-US',
        dir: 'ltr' as const,
        currentDict: {},
        fallbackDict: {},
      }),
      setLocale: (locale: SupportedLocale) => i18n.setLanguage(locale),
      onLocaleChange: (h: (lang: string) => void) => i18n.onChange(h),
      flush: () => log.flush(),
    } as unknown as CapabilityHost
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it.each(['builtin', 'official'] as const)(
    '%s executes the signed bundle rather than the tampered tree',
    async (mode) => {
      const builtinDir = path.join(root, 'builtin')
      const overlayDir = path.join(root, 'builtin-updates')

      // Seed at v1.0.0 (read-only app resources, in this fixture just a plain
      // dir). The overlay below is v1.1.0, so arbitration picks the overlay.
      if (mode === 'builtin') plantPlugin(builtinDir, OVERLAY_ID)

      const { pem, sign: signFn } = keypair()
      const overlayEntryDir = path.join(
        mode === 'builtin' ? overlayDir : path.join(root, 'plugins'),
        OVERLAY_ID
      )
      mkdirSync(path.join(overlayEntryDir, 'dist'), { recursive: true })
      const manifestJSON = JSON.stringify({
        manifestVersion: 1,
        id: OVERLAY_ID,
        name: OVERLAY_ID,
        version: '1.1.0',
        description: 'd',
        categories: ['integration'],
        engines: { motrix: '>=2.0.0' },
        main: 'dist/plugin.js',
        permissions: [],
        activationEvents: ['onStartup'],
        contributes: {},
      })
      writeFileSync(
        path.join(overlayEntryDir, 'motrix-plugin.json'),
        manifestJSON
      )
      // Tree copy carries a TAMPERED marker — must never reach the worker once
      // the overlay's signature is verified.
      writeFileSync(
        path.join(overlayEntryDir, 'dist', 'plugin.js'),
        'globalThis.__MOTRIX_TEST_SOURCE__ = "TREE_TAMPERED"'
      )

      const bundleBytes = makeZip([
        { name: 'motrix-plugin.json', data: Buffer.from(manifestJSON) },
        {
          name: 'dist/plugin.js',
          data: Buffer.from(
            'globalThis.__MOTRIX_TEST_SOURCE__ = "BUNDLE_VERIFIED"'
          ),
        },
      ])
      writeFileSync(
        path.join(
          overlayEntryDir,
          mode === 'builtin' ? 'bundle.moext' : OFFICIAL_ARCHIVE_FILENAME
        ),
        bundleBytes
      )
      writeFileSync(
        path.join(overlayEntryDir, '_overlay.json'),
        JSON.stringify({
          version: 1,
          packageUrl: 'https://dl.motrix.app/p/overlay-demo.moext',
          sha256: createHash('sha256').update(bundleBytes).digest('hex'),
          signature: signFn(bundleBytes),
          recordedAt: 1700000000000,
        })
      )

      if (mode === 'official') {
        await writeInstallRecord(overlayEntryDir, {
          version: 1,
          pluginId: OVERLAY_ID,
          source: {
            type: 'registry',
            url: `registry:${OVERLAY_ID}`,
            bundleSha256: 'a'.repeat(64),
            recordedAt: 0,
          },
          grants: {},
          consentSnapshot: {
            permissions: [],
            optionalPermissions: [],
            hostPermissions: [],
            invokesCommands: [],
            publicCommands: {},
            requestedHeapMB: 32,
            enginesMotrix: '>=2.0.0',
          },
          official: {
            signature: signFn(bundleBytes),
            archiveSha256: createHash('sha256')
              .update(bundleBytes)
              .digest('hex'),
          },
        })
      }

      const registry = new PluginRegistry({
        pluginsDir: path.join(root, 'plugins'),
        builtinDir,
        overlayDir,
        stateStore,
        hostVersion: '2.5.0',
        signingPubkeys: [pem],
      })
      await registry.discover()
      // Discovery must establish the selected signed-package identity.
      expect(
        mode === 'builtin'
          ? registry.get(OVERLAY_ID)?.overlay
          : registry.get(OVERLAY_ID)?.official
      ).toBeDefined()
      expect(registry.get(OVERLAY_ID)?.manifest.version).toBe('1.1.0')

      const host = new PluginHost({
        registry,
        stateStore,
        capabilityHost: capHost,
        workerScriptPath: workerPath,
        appVersion: '2.5.0',
        runtime: 'server',
        hostLanguage: 'en-US',
        // Same ephemeral test key the registry above verified the overlay
        // against — production omits this and falls back to the pinned
        // build-time key, same as PluginRegistryOptions.signingPubkeys.
        signingPubkeys: [pem],
      })

      // Seam: CapabilityBridge sends the manifest+bundleSource to the worker
      // via `this.worker.postMessage({ type: 'init', ..., bundleSource })`.
      // Spying on the real Worker class's prototype (both this file and
      // CapabilityBridge import the same 'node:worker_threads' module) lets us
      // observe the exact string handed to the sandbox without needing the
      // stub worker to echo anything back.
      const postSpy = vi.spyOn(Worker.prototype, 'postMessage')
      try {
        await host.activate(OVERLAY_ID)

        const initCall = postSpy.mock.calls.find(
          ([msg]) => (msg as { type?: string } | undefined)?.type === 'init'
        )
        expect(initCall).toBeDefined()
        const bundleSource = (initCall as [{ bundleSource: string }])[0]
          .bundleSource
        expect(bundleSource).toContain('BUNDLE_VERIFIED')
        expect(bundleSource).not.toContain('TREE_TAMPERED')
        if (mode === 'official') {
          await host.deactivate(OVERLAY_ID)
          writeFileSync(
            path.join(overlayEntryDir, OFFICIAL_ARCHIVE_FILENAME),
            Buffer.concat([bundleBytes, Buffer.from('tampered')])
          )
          await expect(host.activate(OVERLAY_ID)).rejects.toThrow(
            'official_signature_invalid'
          )
        }
      } finally {
        postSpy.mockRestore()
        await host.shutdown()
      }
    }
  )

  // Negative counterpart to the read-path test above: the overlay's
  // bundle.moext bytes are tampered with AFTER the signature was computed
  // (e.g. a userData-write attacker, or post-scan corruption) — modeling
  // scan-time verification having already passed and the file changing
  // before activation. verifyBuiltinSignature must fail against the
  // signature recorded in _overlay.json, activation must reject with
  // builtin_bad_signature, and the worker must never be handed the code.
  it('rejects activation when bundle.moext is tampered after signing', async () => {
    const builtinDir = path.join(root, 'builtin')
    const overlayDir = path.join(root, 'builtin-updates')

    plantPlugin(builtinDir, OVERLAY_ID)

    const { pem, sign: signFn } = keypair()
    const overlayEntryDir = path.join(overlayDir, OVERLAY_ID)
    mkdirSync(path.join(overlayEntryDir, 'dist'), { recursive: true })
    const manifestJSON = JSON.stringify({
      manifestVersion: 1,
      id: OVERLAY_ID,
      name: OVERLAY_ID,
      version: '1.1.0',
      description: 'd',
      categories: ['integration'],
      engines: { motrix: '>=2.0.0' },
      main: 'dist/plugin.js',
      permissions: [],
      activationEvents: ['onStartup'],
      contributes: {},
    })
    writeFileSync(
      path.join(overlayEntryDir, 'motrix-plugin.json'),
      manifestJSON
    )
    writeFileSync(
      path.join(overlayEntryDir, 'dist', 'plugin.js'),
      'globalThis.__MOTRIX_TEST_SOURCE__ = "TREE_COPY"'
    )

    const bundleBytes = makeZip([
      { name: 'motrix-plugin.json', data: Buffer.from(manifestJSON) },
      {
        name: 'dist/plugin.js',
        data: Buffer.from(
          'globalThis.__MOTRIX_TEST_SOURCE__ = "BUNDLE_ORIGINAL"'
        ),
      },
    ])
    const signature = signFn(bundleBytes)
    writeFileSync(path.join(overlayEntryDir, 'bundle.moext'), bundleBytes)
    writeFileSync(
      path.join(overlayEntryDir, '_overlay.json'),
      JSON.stringify({
        version: 1,
        packageUrl: 'https://dl.motrix.app/p/overlay-demo.moext',
        sha256: createHash('sha256').update(bundleBytes).digest('hex'),
        signature,
        recordedAt: 1700000000000,
      })
    )

    const registry = new PluginRegistry({
      pluginsDir: path.join(root, 'plugins'),
      builtinDir,
      overlayDir,
      stateStore,
      hostVersion: '2.5.0',
      signingPubkeys: [pem],
    })
    await registry.discover()
    // Sanity: scan-time verification passed and picked the overlay as
    // effective — the tamper below happens strictly AFTER this point, so
    // this test exercises PluginHost's own re-verification at activate time,
    // not PluginRegistry's scan-time check.
    expect(registry.get(OVERLAY_ID)?.overlay).toBeDefined()

    // Tamper bundle.moext on disk — the signature in _overlay.json still
    // describes the ORIGINAL bytes above.
    writeFileSync(
      path.join(overlayEntryDir, 'bundle.moext'),
      Buffer.concat([bundleBytes, Buffer.from('TAMPERED')])
    )

    const host = new PluginHost({
      registry,
      stateStore,
      capabilityHost: capHost,
      workerScriptPath: workerPath,
      appVersion: '2.5.0',
      runtime: 'server',
      hostLanguage: 'en-US',
      signingPubkeys: [pem],
    })

    const postSpy = vi.spyOn(Worker.prototype, 'postMessage')
    try {
      await expect(host.activate(OVERLAY_ID)).rejects.toMatchObject({
        code: ErrorCode.PluginManifestInvalid,
        message: 'plugin.update.builtin_bad_signature',
      })
      // Rejection happens before any worker is spun up / handed code.
      expect(postSpy).not.toHaveBeenCalled()
    } finally {
      postSpy.mockRestore()
      await host.shutdown()
    }
  })
})
