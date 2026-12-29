import path from 'node:path'
import { getLogger } from '@core/logger'
import type { AppliedDownloadProxyPolicy } from '@core/proxy/applied-download-proxy-policy'
import {
  extractAria2ProxyCredentials,
  stripAria2ProxyCredentials,
} from '@core/proxy/aria2-proxy-routing'
import type { ProxyBridgeResolver } from '@core/proxy/proxy-bridge-manager'
import type { Aria2ProxyOptions } from '@core/proxy/serializers'
import { ENGINE_RPC_PORT } from '@shared/constants'
import { AppError, ErrorCode } from '@shared/errors'
import { Events } from '@shared/protocol/events'
import {
  type EngineCompatibilityWarningPayload,
  type EngineDiagnosticReport,
  type EngineFailureInfo,
  type EngineFailurePayload,
  EngineFailureReason,
  type EngineFeatureReport,
  EngineProcessOwnership,
  EngineRecoveryAction,
  EngineRecoveryRecommendation,
  type EngineRecoveryRequest,
  type EngineRecoveryResult,
  EngineState,
  type EngineStatusSnapshot,
} from '@shared/types/engine'
import type { EngineSettings } from '@shared/types/settings'
import type { EventBus } from '../events/event-bus'
import { probePrecise } from '../probe/disk-probe'
import type { SettingsManager } from '../settings/settings-manager'
import type { Aria2Adapter } from './aria2/aria2-adapter'
import type { Aria2ConfigBuilder } from './aria2/aria2-config-builder'
import {
  Aria2ProbeError,
  type Aria2ProcessManager,
} from './aria2/aria2-process-manager'
import type { Aria2RpcClient } from './aria2/aria2-rpc-client'
import { recoverAria2SessionIdentity } from './aria2/aria2-session-identity-recovery'
import { isSqliteCorruptionDiagnostic } from './aria2/aria2-sqlite-recovery'
import {
  BASE_RPC_STARTUP_MS,
  readStartupDuration,
  saveStartupDuration,
  startupTimeoutMs,
} from './aria2/aria2-startup'
import type { Aria2TrustStore } from './aria2/aria2-trust-store'
import { recommend } from './aria2/aria2-tuning'
import type { EngineStartupGuard } from './aria2/completed-task-startup-guard'
import {
  isMotrixFork,
  STANDARD_ARIA2_CONNECTION_LIMIT,
} from './aria2/feature-report'
import type { DirectResourceMetadataProfile } from './engine-adapter'
import type { EngineSessionRecoveryStore } from './engine-session-recovery'
import { checkPort, findAvailablePort } from './port-check'

const log = getLogger('engine')

// Allow for the probe (including Windows retry delays) before spawn and
// mandatory reconciliation after the RPC handshake.
const PROBE_ALLOWANCE_MS = 60_000
const READY_GRACE_MS = 15_000

const BACKOFF_BASE = 1_000
const BACKOFF_MAX = 30_000
const MAX_RESTARTS = 5
const HEALTH_CHECK_INTERVAL = 30_000
const MAX_CONSECUTIVE_FAILURES = 3

function sameProxyOptions(
  left: Aria2ProxyOptions | null,
  right: Aria2ProxyOptions | null
): boolean {
  if (left === null || right === null) return left === right
  return left.allProxy === right.allProxy && left.noProxy === right.noProxy
}

const CONCURRENCY_OPTION = 'max-concurrent-downloads'
const HOT_ENGINE_OPTIONS = {
  maxConnectionPerServer: 'max-connection-per-server',
  split: 'split',
  minSplitSize: 'min-split-size',
  userAgent: 'user-agent',
  connectTimeout: 'connect-timeout',
  socketTimeout: 'timeout',
  maxTries: 'max-tries',
  retryWait: 'retry-wait',
  lowestSpeedLimit: 'lowest-speed-limit',
  btMaxPeers: 'bt-max-peers',
  btEnableLpd: 'bt-enable-lpd',
  seedRatio: 'seed-ratio',
  remoteTime: 'remote-time',
} as const satisfies Partial<Record<keyof EngineSettings, string>>

function getBackoffDelay(attempt: number): number {
  return Math.min(BACKOFF_BASE * 2 ** attempt, BACKOFF_MAX)
}

export class EngineSupervisor {
  private sessionRecoveryStore?: EngineSessionRecoveryStore
  private state: EngineState = EngineState.Stopped
  private featureReport: EngineFeatureReport | null = null
  private getEffectiveLimits:
    | (() => { download: number; upload: number })
    | null = null
  private binaryPath: string | null = null
  private restartAttempts = 0
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null
  private consecutiveFailures = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private stopping: 'restart' | 'shutdown' | null = null
  private stopPromise: Promise<void> | null = null
  private startup: AbortController | null = null
  private readyDeadline = 0
  private readonly readyWaiters = new Set<(state: EngineState) => void>()
  private suppressExitHandling = false
  private lastError: string | null = null
  private failure: EngineFailureInfo | null = null
  private lastStartArgs: string[] = []
  private appliedConcurrency?: number
  // Monotonic per-instance counter for EngineFailurePayload.incidentId.
  // Resets to 0 on every new EngineSupervisor (i.e. every boot) — it is
  // deliberately NOT persisted or derived from anything durable.
  private failureSeq = 0
  private sqliteFallbackActive = false
  private sqliteFallbackAttempted = false
  private restartPromise: Promise<void> | null = null
  private preReadyMaintenance: (() => Promise<void>) | null = null
  private startupGuard: EngineStartupGuard | null = null

  constructor(
    private eventBus: EventBus,
    private settingsManager: SettingsManager,
    private processManager: Aria2ProcessManager,
    private configBuilder: Aria2ConfigBuilder,
    private trustStore: Aria2TrustStore,
    private rpcClient: Aria2RpcClient,
    private adapter: Aria2Adapter,
    private proxyBridge: Pick<ProxyBridgeResolver, 'resolveForDownload'>,
    private appliedDownloadProxyPolicy?: Pick<
      AppliedDownloadProxyPolicy,
      'commit' | 'markUnavailable'
    > &
      Partial<Pick<AppliedDownloadProxyPolicy, 'publishStartupRoute'>>
  ) {
    // Wire up process exit handler
    this.processManager.onError = (error) => {
      const code = (error as NodeJS.ErrnoException).code
      this.startup?.abort(
        new Error(`aria2 process error during startup (${code ?? 'unknown'})`)
      )
    }
    this.processManager.onExit = (code, signal) => {
      if (this.stopping || this.suppressExitHandling) return
      if (this.state === EngineState.Ready) {
        this.handleUnexpectedExit(code)
      } else if (this.state === EngineState.Starting) {
        this.startup?.abort(
          new Error(`aria2 exited during startup (${signal ?? `code ${code}`})`)
        )
      }
    }
  }

  getState(): EngineState {
    return this.state
  }

  getFeatureReport(): EngineFeatureReport | null {
    return this.featureReport
  }

  getLastError(): string | null {
    return this.lastError
  }

  getStatus(): EngineStatusSnapshot {
    return {
      state: this.state,
      featureReport: this.featureReport,
      failure: this.failure,
      managedPid: this.processManager.isRunning()
        ? this.processManager.getPid()
        : null,
    }
  }

  async start(binaryPath: string): Promise<void> {
    if (this.stopPromise) return
    this.stopping = null
    this.binaryPath = binaryPath
    this.restartAttempts = 0
    this.sqliteFallbackActive = false
    this.sqliteFallbackAttempted = false
    await this.doStart()
  }

  restart(): Promise<void> {
    if (this.restartPromise) return this.restartPromise
    if (!this.binaryPath) {
      return Promise.reject(
        new Error('EngineSupervisor.restart called before start')
      )
    }
    const path = this.binaryPath
    const restartPromise = this.performRestart(path).finally(() => {
      if (this.restartPromise === restartPromise) {
        this.restartPromise = null
      }
    })
    this.restartPromise = restartPromise
    return restartPromise
  }

  private async performRestart(path: string): Promise<void> {
    if (this.stopping === 'shutdown') return
    this.prepareToStop('restart')
    await this.stopOnce()
    // App shutdown takes precedence even if it begins during the RPC grace period.
    if (this.stopping === 'restart') await this.start(path)
  }

  setEffectiveLimitsProvider(
    fn: () => { download: number; upload: number }
  ): void {
    this.getEffectiveLimits = fn
  }

  /** Required reconciliation runs under a paused startup, before Ready. */
  setStartupGuard(guard: EngineStartupGuard): void {
    this.startupGuard = guard
  }

  setSessionRecoveryStore(store: EngineSessionRecoveryStore): void {
    this.sessionRecoveryStore = store
  }

  /** Register best-effort engine maintenance that runs after RPC connects but before Ready. */
  setPreReadyMaintenance(maintenance: () => Promise<void>): void {
    this.preReadyMaintenance = maintenance
  }

  /**
   * HOT-update the aria2 speed limits via `aria2.changeGlobalOption`. No-op
   * when the engine is not Ready (cold start picks up limits via `buildArgs`).
   */
  async applySpeedLimits(limits: {
    download: number
    upload: number
  }): Promise<void> {
    if (this.state !== EngineState.Ready) return
    await this.rpcClient.changeGlobalOption({
      'max-overall-download-limit': String(limits.download),
      'max-overall-upload-limit': String(limits.upload),
    })
  }

  /**
   * HOT-update the aria2 DNS resolver via `aria2.changeGlobalOption`.
   * No-op when the engine is not Ready (cold start picks up the value via
   * `buildArgs`). Applies to new and waiting downloads only — active
   * downloads keep the resolver they started with.
   */
  async applyAsyncDns(asyncDns: boolean): Promise<void> {
    if (this.state !== EngineState.Ready) return
    await this.rpcClient.changeGlobalOption({
      'async-dns': String(asyncDns),
    })
  }

  /**
   * HOT-update the default directory inherited by downloads created directly
   * through aria2 JSON-RPC. Motrix-owned task creation continues to pass its
   * selected directory per task.
   */
  async applyDefaultSaveDir(dir: string): Promise<void> {
    if (this.state !== EngineState.Ready) return
    await this.rpcClient.changeGlobalOption({ dir })
  }

  /** HOT-update changed runtime engine settings without restarting aria2. */
  async applyEngineSettings(
    previous: EngineSettings,
    next: EngineSettings
  ): Promise<void> {
    const persistedNext = await this.persistCompatibilityLimits(next)
    if (this.state !== EngineState.Ready) return

    const compatiblePrevious = this.applyCompatibilityLimits(previous)
    const compatibleNext = this.applyCompatibilityLimits(persistedNext)
    const params: Record<string, string> = {}
    for (const [key, option] of Object.entries(HOT_ENGINE_OPTIONS) as Array<
      [keyof typeof HOT_ENGINE_OPTIONS, string]
    >) {
      if (compatiblePrevious[key] !== compatibleNext[key]) {
        params[option] = String(compatibleNext[key])
      }
    }
    // Other settings handlers can finish after a newer downloads save.
    // Compare the latest persisted limit with the last acknowledged value.
    const limit = this.settingsManager.getEngine().maxConcurrentDownloads
    const changesLimit = limit !== this.appliedConcurrency
    if (changesLimit) {
      params[CONCURRENCY_OPTION] = String(limit)
      // Retry on the next save if the RPC response is lost.
      this.appliedConcurrency = undefined
    }
    if (Object.keys(params).length === 0) return
    await this.rpcClient.changeGlobalOption(params)
    if (changesLimit) this.appliedConcurrency = limit
  }

  private applyCompatibilityLimits(settings: EngineSettings): EngineSettings {
    const report = this.featureReport
    if (!report || isMotrixFork(report)) return settings

    return {
      ...settings,
      maxConnectionPerServer: Math.min(
        settings.maxConnectionPerServer,
        STANDARD_ARIA2_CONNECTION_LIMIT
      ),
      split: Math.min(settings.split, STANDARD_ARIA2_CONNECTION_LIMIT),
    }
  }

  private async persistCompatibilityLimits(
    settings: EngineSettings
  ): Promise<EngineSettings> {
    const compatible = this.applyCompatibilityLimits(settings)
    if (
      compatible.maxConnectionPerServer === settings.maxConnectionPerServer &&
      compatible.split === settings.split
    ) {
      return settings
    }

    const persisted: EngineSettings = {
      ...compatible,
      // Named profiles re-apply their fixed values during validation. Move
      // the adjusted settings to custom so 16 remains the durable truth.
      performanceProfile: 'custom',
    }
    try {
      await this.settingsManager.update({
        engine: {
          performanceProfile: persisted.performanceProfile,
          maxConnectionPerServer: persisted.maxConnectionPerServer,
          split: persisted.split,
        },
      })
    } catch (error) {
      // A settings write failure must not revive the original startup crash.
      // The in-memory compatibility values still let this engine run safely.
      log.warn(
        { err: error },
        'failed to persist aria2 compatibility limits; using runtime limits'
      )
      return compatible
    }
    return persisted
  }

  private async resolveRuntimeEngineSettings(
    settings: EngineSettings
  ): Promise<EngineSettings> {
    if (settings.performanceProfile !== 'auto') return settings

    const downloadPath = this.settingsManager.getApp().defaultSaveDir
    try {
      const probe = await probePrecise(downloadPath)
      const tuning = recommend(probe, null)
      return {
        ...settings,
        diskCache: tuning.diskCache,
        split: tuning.split,
        minSplitSize: tuning.minSplitSize,
      }
    } catch (error) {
      log.warn(
        { err: error, downloadPath },
        'automatic performance probe failed; using profile defaults'
      )
      return settings
    }
  }

  /**
   * HOT-update the aria2 proxy via `aria2.changeGlobalOption`. No-op when
   * the engine is not Ready (cold start picks up proxy via `buildArgs`).
   * Pass `null` to clear the proxy (sends empty strings, which aria2
   * treats as "no proxy" at runtime).
   */
  async applyProxyChange(
    opts: { allProxy: string; noProxy: string } | null
  ): Promise<boolean> {
    if (this.state !== EngineState.Ready) return false
    await this.writeGlobalProxyOptions(opts)
    return true
  }

  private async writeGlobalProxyOptions(
    opts: Aria2ProxyOptions | null
  ): Promise<void> {
    const proxyCredentials = opts
      ? extractAria2ProxyCredentials(opts.allProxy)
      : { username: '', password: '' }
    const proxyEndpoint = opts ? stripAria2ProxyCredentials(opts.allProxy) : ''
    if (!proxyCredentials || proxyEndpoint === null) {
      throw new TypeError('Unsupported aria2 proxy credentials')
    }
    const params = {
      'all-proxy': proxyEndpoint,
      'http-proxy': '',
      'http-proxy-user': '',
      'http-proxy-passwd': '',
      'https-proxy': '',
      'https-proxy-user': '',
      'https-proxy-passwd': '',
      'ftp-proxy': '',
      'ftp-proxy-user': '',
      'ftp-proxy-passwd': '',
      'all-proxy-user': proxyCredentials.username,
      'all-proxy-passwd': proxyCredentials.password,
      'no-proxy': opts?.noProxy ?? '',
      'proxy-method': 'get',
    }
    await this.rpcClient.changeGlobalOption(params)
  }

  /**
   * Synchronously fence process-exit handling before asynchronous app cleanup.
   * Windows can terminate child processes as soon as session end begins, so
   * waiting until stop() reaches gracefulStop() can misclassify that expected
   * exit as an engine crash.
   */
  prepareForShutdown(): void {
    this.prepareToStop('shutdown')
  }

  private prepareToStop(reason: 'restart' | 'shutdown'): void {
    this.stopping = reason
    // Requests can arrive before start(), when there will be no transition
    // to Stopped to release them if the application quits during bootstrap.
    for (const notify of this.readyWaiters) notify(EngineState.Stopped)
    this.startup?.abort()
    this.stopHealthCheck()
    this.clearRestartTimer()
  }

  stop(): Promise<void> {
    this.prepareForShutdown()
    return this.stopOnce()
  }

  private stopOnce(): Promise<void> {
    this.stopPromise ??= this.performStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  private async performStop(): Promise<void> {
    if (this.processManager.isRunning()) {
      // SIGTERM is forceful on Windows. Give a connected aria2 a chance to
      // flush its SQLite and text sessions before falling back to signals.
      // On Unix SIGTERM already triggers that flush without the RPC delay.
      if (process.platform === 'win32' && this.rpcClient.isConnected()) {
        await this.processManager.gracefulStop(30_000, () =>
          this.rpcClient.shutdown()
        )
      } else {
        await this.processManager.gracefulStop(30_000)
      }
    }
    this.rpcClient.disconnect()
    this.setState(EngineState.Stopped)
  }

  private async doStart(): Promise<void> {
    if (!this.binaryPath || this.stopping) return

    // A stopped attempt stays cancelled even if restart() resets stopping
    // before a slow probe, session read or socket callback returns.
    this.startup?.abort()
    const startup = new AbortController()
    const { signal } = startup
    this.startup = startup
    this.readyDeadline =
      performance.now() + PROBE_ALLOWANCE_MS + BASE_RPC_STARTUP_MS
    this.setState(EngineState.Starting)
    this.lastError = null
    this.failure = null

    let phase: 'probe' | 'config' | 'spawn' | 'rpc' = 'probe'
    let engineSettings: EngineSettings | null = null

    try {
      const featureReport = await this.processManager.probe(this.binaryPath)
      signal.throwIfAborted()

      this.featureReport = featureReport
      // The adapter's durable-remove trust gate reads its own featureReport,
      // and nothing calls adapter.connect() in production — inject the report
      // we just probed so the gate reflects the real engine version.
      this.adapter.setFeatureReport(featureReport)
      if (!isMotrixFork(featureReport)) {
        const payload: EngineCompatibilityWarningPayload = {
          version: featureReport.version,
          connectionLimit: STANDARD_ARIA2_CONNECTION_LIMIT,
        }
        this.eventBus.emit(Events.EngineCompatibilityWarning, payload)
      }

      // Step 2: Ensure config and build args
      phase = 'config'
      await this.configBuilder.ensureUserConfig()
      signal.throwIfAborted()
      const processEnv = await this.trustStore.prepareEnvironment()
      signal.throwIfAborted()

      const configuredEngineSettings = this.settingsManager.getEngine()
      const resolvedEngineSettings = this.applyCompatibilityLimits(
        await this.resolveRuntimeEngineSettings(
          await this.persistCompatibilityLimits(configuredEngineSettings)
        )
      )
      signal.throwIfAborted()
      engineSettings = this.sqliteFallbackActive
        ? { ...resolvedEngineSettings, sqlite3Persistence: false }
        : resolvedEngineSettings
      // Aria2RpcClient is long-lived and caches its credential. Refresh it on
      // every start so an explicit settings rotation authenticates the first
      // RPC sent to the newly spawned aria2 process.
      this.rpcClient.setSecret(engineSettings.rpcSecret)
      const configuredProxy = structuredClone(this.settingsManager.getProxy())
      const resolvedProxy =
        await this.proxyBridge.resolveForDownload(configuredProxy)
      signal.throwIfAborted()
      const defaultSaveDir = this.settingsManager.getApp().defaultSaveDir
      // Provider is wired by the shell (Task 8) before start() in production;
      // the { 0, 0 } (unlimited) fallback only fires in tests or if start()
      // runs before the controller attaches.
      const effective = this.getEffectiveLimits?.() ?? {
        download: 0,
        upload: 0,
      }
      const sqliteActive =
        featureReport.hasSqlitePersistence &&
        engineSettings.sqlite3Persistence === true
      const loadTextSession =
        !sqliteActive && (await this.configBuilder.hasSavedSession())
      signal.throwIfAborted()
      log.debug(
        {
          rpcPort: engineSettings.rpcPort,
          rpcSecretLength: engineSettings.rpcSecret.length,
        },
        'preparing aria2 RPC configuration'
      )
      const args = this.configBuilder.buildArgs(
        engineSettings,
        featureReport.hasSqlitePersistence,
        resolvedProxy,
        effective,
        defaultSaveDir,
        loadTextSession
      )
      this.lastStartArgs = args

      // Step 3: Port check
      const portAvailable = await checkPort(engineSettings.rpcPort)
      signal.throwIfAborted()
      if (!portAvailable) {
        const processInfo = await this.processManager.inspectPort(
          engineSettings.rpcPort,
          { binaryPath: this.binaryPath, args }
        )
        signal.throwIfAborted()
        this.recordFailure(
          EngineFailureReason.PortInUse,
          `RPC port ${engineSettings.rpcPort} is already in use`
        )
        this.eventBus.emit(Events.PortConflict, {
          port: engineSettings.rpcPort,
          process: processInfo,
        })
        this.setState(EngineState.Failed)
        return
      }

      // Repair known fork session identities only after the RPC ownership
      // check, and before the completed-task guard reads persisted run intent.
      let entries = 0
      if (sqliteActive) {
        const recovery = await recoverAria2SessionIdentity(
          this.configBuilder.resolveSqliteDbPath(engineSettings),
          () => !signal.aborted && !this.processManager.isRunning(),
          this.sessionRecoveryStore,
          (count) => {
            entries = count
          }
        )
        if (recovery)
          log.warn(recovery, 'recovered aria2 metadata task identities')
      }

      // Step 4: Spawn process (abort if stop() was called during earlier awaits)
      signal.throwIfAborted()
      phase = 'spawn'
      const guardedStartup = await this.startupGuard?.prepare(args)
      signal.throwIfAborted()
      const startArgs = guardedStartup?.args ?? args
      this.lastStartArgs = startArgs
      const timingPath = this.configBuilder.startupTimingPath
      const previousMs = timingPath ? await readStartupDuration(timingPath) : 0
      signal.throwIfAborted()
      const timeoutMs = startupTimeoutMs(entries, previousMs)
      await this.processManager.spawn(this.binaryPath, startArgs, processEnv)

      // Step 5: Connect RPC
      phase = 'rpc'
      signal.throwIfAborted()
      const started = performance.now()
      this.readyDeadline = started + timeoutMs + READY_GRACE_MS
      await this.rpcClient.connect(engineSettings.rpcPort, {
        timeoutMs,
        signal,
      })
      signal.throwIfAborted()
      const connectMs = Math.round(performance.now() - started)
      log.info({ connectMs, timeoutMs, entries }, 'aria2 RPC connected')
      // Unlike best-effort maintenance, failure here must stop the paused
      // process. Otherwise a known completed GID can recreate deleted files.
      await guardedStartup?.reconcile(() => signal.aborted)
      signal.throwIfAborted()
      if (this.preReadyMaintenance) {
        try {
          await this.preReadyMaintenance()
        } catch (error) {
          // Startup reconciliation also runs after Ready. Maintenance narrows
          // the visibility/resume window but must not make aria2 unavailable.
          log.warn({ err: error }, 'pre-ready engine maintenance failed')
        }
        signal.throwIfAborted()
      }
      // Raw JSON-RPC clients commonly omit per-task options. Seed the global
      // template so their new HTTP/FTP tasks retain aria2's historical Motrix
      // resume behavior. Motrix-owned recovery still overrides `continue`
      // explicitly per task where safety requires it.
      await this.rpcClient.changeGlobalOption({ continue: 'true' })
      signal.throwIfAborted()
      // Inspect only a sanitized compatibility decision. Raw global options
      // can contain passwords, custom headers and cookie paths and must never
      // be cached on the adapter or published to task composition.
      let pendingMetadataProfile: DirectResourceMetadataProfile | null = null
      try {
        pendingMetadataProfile =
          typeof this.adapter.inspectDirectResourceMetadataProfile ===
          'function'
            ? await this.adapter.inspectDirectResourceMetadataProfile()
            : null
      } catch (error) {
        log.debug(
          { err: error },
          'aria2 HTTP metadata request profile inspection failed closed'
        )
      }

      // Step 6: Ready
      signal.throwIfAborted()
      // A save during startup persists immediately, but hot updates wait for
      // Ready. Re-read after each write in case another save raced the RPC.
      this.appliedConcurrency = engineSettings.maxConcurrentDownloads
      const reconcileConcurrency = async () => {
        while (!signal.aborted) {
          const limit = this.settingsManager.getEngine().maxConcurrentDownloads
          if (limit === this.appliedConcurrency) return
          await this.rpcClient.changeGlobalOption({
            [CONCURRENCY_OPTION]: String(limit),
          })
          signal.throwIfAborted()
          this.appliedConcurrency = limit
        }
      }
      const publishReady = () => {
        signal.throwIfAborted()
        if (timingPath)
          void saveStartupDuration(timingPath, previousMs, connectMs)
        this.adapter.setDirectResourceMetadataProfile?.(pendingMetadataProfile)
        this.setState(EngineState.Ready)
      }
      if (this.appliedDownloadProxyPolicy?.publishStartupRoute) {
        const published =
          await this.appliedDownloadProxyPolicy.publishStartupRoute(
            async () => {
              // A proxy update can be persisted after buildArgs() captured its
              // startup route but before aria2 connects. Re-resolve under the
              // policy writer and repair aria2 before publishing Ready.
              const latestConfiguredProxy = structuredClone(
                this.settingsManager.getProxy()
              )
              const latestResolvedProxy =
                await this.proxyBridge.resolveForDownload(latestConfiguredProxy)
              signal.throwIfAborted()
              if (!sameProxyOptions(resolvedProxy, latestResolvedProxy)) {
                await this.writeGlobalProxyOptions(latestResolvedProxy)
              }
              await reconcileConcurrency()
              return latestResolvedProxy
            },
            publishReady,
            () => this.startup === startup && !this.stopping
          )
        if (!published) return
      } else {
        await reconcileConcurrency()
        signal.throwIfAborted()
        this.appliedDownloadProxyPolicy?.commit(resolvedProxy)
        publishReady()
      }
      this.lastError = null
      this.failure = null
      this.restartAttempts = 0
      this.consecutiveFailures = 0
      this.startHealthCheck()
    } catch (err) {
      if (this.stopping || this.startup !== startup) return
      const exited = signal.aborted
      if (exited) await this.processManager.drainStartupOutput?.()
      if (this.stopping || this.startup !== startup) return
      const failure = signal.reason ?? err
      this.lastError =
        failure instanceof Error ? failure.message : String(failure)
      const stderr = this.processManager.getRecentStderr?.() ?? ''
      // Preserve the startup identity failure instead of its later connection
      // refusal. Only capture the fixed diagnostic, never raw task options.
      const gidConflict = stderr.match(
        /\bGID [0-9a-f]{16} is not unique\./i
      )?.[0]
      if (phase === 'rpc' && gidConflict) this.lastError = gidConflict

      // A process can be alive even though RPC connection failed. Always
      // tear down a process spawned by this supervisor before entering Failed;
      // otherwise stop() used to skip it and leave aria2 holding the port.
      if (this.processManager.isRunning()) {
        this.suppressExitHandling = true
        try {
          await this.processManager.gracefulStop(5_000)
        } catch (cleanupError) {
          log.warn({ err: cleanupError }, 'failed-start cleanup failed')
        } finally {
          this.suppressExitHandling = false
        }
      }
      if (this.stopping || this.startup !== startup) return
      this.rpcClient.disconnect()

      if (
        engineSettings &&
        (await this.tryActivateSqliteFallback(
          engineSettings,
          `${this.lastError}\n${stderr}`
        ))
      ) {
        if (this.stopping || this.startup !== startup) return
        this.setState(EngineState.Restarting)
        await this.doStart()
        return
      }

      const reason =
        phase === 'probe'
          ? EngineFailureReason.BinaryUnavailable
          : phase === 'spawn' || exited
            ? EngineFailureReason.SpawnFailed
            : phase === 'rpc'
              ? EngineFailureReason.RpcUnavailable
              : EngineFailureReason.Unknown
      const probeCode =
        err instanceof Aria2ProbeError ? err.probeCode : undefined
      this.recordFailure(reason, this.lastError, probeCode)
      log.error(
        {
          err: this.lastError,
          phase,
          reason,
          probeCode,
          binaryPath: this.binaryPath,
        },
        'start failed'
      )
      this.setState(EngineState.Failed)
    } finally {
      if (this.startup === startup) this.startup = null
    }
  }

  private async tryActivateSqliteFallback(
    settings: EngineSettings,
    diagnostic: string
  ): Promise<boolean> {
    if (
      this.sqliteFallbackAttempted ||
      this.sqliteFallbackActive ||
      !this.featureReport?.hasSqlitePersistence ||
      !settings.sqlite3Persistence ||
      !isSqliteCorruptionDiagnostic(diagnostic)
    ) {
      return false
    }

    this.sqliteFallbackAttempted = true
    let quarantine: Awaited<
      ReturnType<Aria2ConfigBuilder['quarantineSqliteDatabase']>
    > | null = null
    try {
      quarantine = await this.configBuilder.quarantineSqliteDatabase(settings)
    } catch (error) {
      // Disabling the backend still gives the text session a chance to start.
      // Keep the original database untouched if the recoverable move failed.
      log.warn({ err: error }, 'failed to quarantine corrupt aria2 database')
    }

    this.sqliteFallbackActive = true
    try {
      await this.settingsManager.update({
        engine: { sqlite3Persistence: false },
      })
    } catch (error) {
      log.warn(
        { err: error },
        'failed to persist aria2 SQLite fallback setting; using runtime fallback'
      )
    }
    log.warn(
      {
        databasePath: quarantine?.databasePath,
        quarantinePaths: quarantine?.moved,
        textSessionAvailable: await this.configBuilder.hasSavedSession(),
      },
      'corrupt aria2 SQLite persistence quarantined; retrying with text session'
    )
    return true
  }

  private handleUnexpectedExit(code: number | null): void {
    this.stopHealthCheck()
    this.recordFailure(
      EngineFailureReason.UnexpectedExit,
      code === null
        ? 'aria2 exited unexpectedly'
        : `aria2 exited unexpectedly with code ${code}`
    )
    this.restartWithBackoff()
  }

  private restartWithBackoff(): void {
    if (this.restartAttempts >= MAX_RESTARTS) {
      if (!this.failure) {
        this.recordFailure(
          EngineFailureReason.Unknown,
          'aria2 restart attempts were exhausted'
        )
      }
      this.setState(EngineState.Failed)
      return
    }

    this.setState(EngineState.Restarting)
    const delay = getBackoffDelay(this.restartAttempts)
    this.restartAttempts++

    this.restartTimer = setTimeout(async () => {
      if (this.processManager.isRunning()) {
        this.suppressExitHandling = true
        try {
          await this.processManager.gracefulStop(5_000)
        } finally {
          this.suppressExitHandling = false
        }
      }
      this.rpcClient.disconnect()
      await this.doStart()
    }, delay)
  }

  private startHealthCheck(): void {
    this.consecutiveFailures = 0
    this.healthCheckTimer = setInterval(async () => {
      if (this.state !== EngineState.Ready) return

      try {
        await this.rpcClient.getVersion()
        this.consecutiveFailures = 0
      } catch {
        if (this.stopping) return
        this.consecutiveFailures++
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.stopHealthCheck()
          this.recordFailure(
            EngineFailureReason.HealthCheckFailed,
            'aria2 stopped responding to health checks'
          )
          this.restartWithBackoff()
        }
      }
    }, HEALTH_CHECK_INTERVAL)
  }

  private stopHealthCheck(): void {
    if (this.healthCheckTimer !== null) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = null
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private setState(newState: EngineState): void {
    const prev = this.state
    if (prev === newState) return
    this.state = newState

    if (newState !== EngineState.Ready) {
      this.adapter.setDirectResourceMetadataProfile?.(null)
      this.appliedDownloadProxyPolicy?.markUnavailable()
    }

    this.eventBus.emit(Events.EngineStateChanged, newState)

    if (prev === EngineState.Ready && newState !== EngineState.Ready) {
      this.eventBus.emit(Events.EngineDisconnected)
    }
    if (prev !== EngineState.Ready && newState === EngineState.Ready) {
      this.eventBus.emit(Events.EngineRecovered)
    }
  }

  async diagnose(): Promise<EngineDiagnosticReport> {
    const binaryPath = this.binaryPath
    const engineSettings = this.settingsManager.getEngine()
    let binaryAvailable = false
    let binaryVersion: string | null = null

    if (binaryPath) {
      try {
        const report = await this.processManager.probe(binaryPath)
        binaryAvailable = true
        binaryVersion = report.version
      } catch {
        // The report below carries the failed binary check.
      }
    }

    const portAvailable = await checkPort(engineSettings.rpcPort)
    const expected = this.expectedProcess()
    let processInfo =
      !portAvailable && expected
        ? await this.processManager.inspectPort(
            engineSettings.rpcPort,
            expected
          )
        : null
    if (
      !processInfo &&
      this.state === EngineState.Ready &&
      this.processManager.isRunning() &&
      this.processManager.getPid() !== null
    ) {
      processInfo = {
        // Checked above; the non-null assertion only bridges TS narrowing
        // across the second method call.
        pid: this.processManager.getPid() as number,
        name: binaryPath ? path.basename(binaryPath) : 'aria2c',
        executableName: binaryPath ? path.basename(binaryPath) : null,
        ownership: EngineProcessOwnership.CurrentApp,
        safeToTerminate: true,
      }
    }
    const expectedListener =
      this.state === EngineState.Ready &&
      processInfo?.ownership === EngineProcessOwnership.CurrentApp
    const canForceTerminate =
      this.state !== EngineState.Ready && Boolean(processInfo?.safeToTerminate)
    const canSwitchPort =
      this.state !== EngineState.Ready && !portAvailable && !canForceTerminate
    const canRetry =
      this.state !== EngineState.Ready && binaryAvailable && portAvailable
    const suggestedRpcPort = canSwitchPort
      ? await findAvailablePort(engineSettings.rpcPort + 1)
      : null
    const defaultRpcIsCurrent = engineSettings.rpcPort === ENGINE_RPC_PORT
    const defaultRpcAvailable = defaultRpcIsCurrent
      ? portAvailable
      : await checkPort(ENGINE_RPC_PORT)
    const defaultRpcProcess =
      !defaultRpcIsCurrent && !defaultRpcAvailable && expected
        ? await this.processManager.inspectPort(ENGINE_RPC_PORT, expected)
        : defaultRpcIsCurrent
          ? processInfo
          : null
    const defaultRpcRequiresTermination = Boolean(
      defaultRpcProcess?.safeToTerminate
    )
    const recommendation =
      this.state === EngineState.Ready
        ? EngineRecoveryRecommendation.None
        : canForceTerminate
          ? EngineRecoveryRecommendation.ForceTerminate
          : canSwitchPort
            ? EngineRecoveryRecommendation.SwitchPort
            : canRetry
              ? EngineRecoveryRecommendation.Retry
              : EngineRecoveryRecommendation.None

    return {
      ...this.getStatus(),
      generatedAt: Date.now(),
      binary: {
        name: binaryPath ? path.basename(binaryPath) : 'aria2c',
        available: binaryAvailable,
        version: binaryVersion,
      },
      rpc: {
        port: engineSettings.rpcPort,
        available: portAvailable,
        expectedListener,
        connection: this.rpcClient.getConnectionStatus(),
      },
      process: processInfo,
      defaultRpc: {
        port: ENGINE_RPC_PORT,
        isCurrent: defaultRpcIsCurrent,
        available: defaultRpcAvailable,
        process: defaultRpcProcess,
        canRestore:
          !defaultRpcIsCurrent &&
          (defaultRpcAvailable || defaultRpcRequiresTermination),
        requiresTermination: defaultRpcRequiresTermination,
      },
      suggestedRpcPort,
      canRetry,
      canForceTerminate,
      canSwitchPort: canSwitchPort && suggestedRpcPort !== null,
      recommendation,
    }
  }

  async recover(request: EngineRecoveryRequest): Promise<EngineRecoveryResult> {
    if (!this.binaryPath) {
      throw new AppError(
        ErrorCode.EngineStartFailed,
        'Engine recovery is unavailable before the first start attempt'
      )
    }

    const previousRpcPort = this.settingsManager.getEngine().rpcPort

    if (
      request.action === EngineRecoveryAction.RestoreDefaultPort &&
      previousRpcPort === ENGINE_RPC_PORT
    ) {
      return {
        ok: this.state === EngineState.Ready,
        previousRpcPort,
        rpcPort: previousRpcPort,
        status: this.getStatus(),
      }
    }

    if (request.action === EngineRecoveryAction.ForceTerminate) {
      const expected = this.expectedProcess()
      if (!expected || request.expectedPid === undefined) {
        throw new AppError(
          ErrorCode.EngineProcessOwnershipUnverified,
          'A verified aria2 process is required for force termination'
        )
      }
      await this.processManager.forceTerminateVerified(
        request.expectedPid,
        previousRpcPort,
        expected
      )
    }

    if (request.action === EngineRecoveryAction.SwitchPort) {
      const nextPort = await findAvailablePort(previousRpcPort + 1)
      if (nextPort === null) {
        throw new AppError(
          ErrorCode.EngineStartFailed,
          'No available RPC port was found'
        )
      }
      await this.settingsManager.update({ engine: { rpcPort: nextPort } })
    }

    if (request.action === EngineRecoveryAction.RestoreDefaultPort) {
      const defaultPortAvailable = await checkPort(ENGINE_RPC_PORT)
      if (!defaultPortAvailable) {
        const expected = this.expectedProcess()
        const processInfo = expected
          ? await this.processManager.inspectPort(ENGINE_RPC_PORT, expected)
          : null
        if (
          !expected ||
          !processInfo?.safeToTerminate ||
          request.expectedPid !== processInfo.pid
        ) {
          throw new AppError(
            ErrorCode.EngineProcessOwnershipUnverified,
            `Port ${ENGINE_RPC_PORT} is occupied by a process that Motrix cannot safely terminate`
          )
        }
        await this.processManager.forceTerminateVerified(
          processInfo.pid,
          ENGINE_RPC_PORT,
          expected
        )
      }
      await this.settingsManager.update({
        engine: { rpcPort: ENGINE_RPC_PORT },
      })
    }

    await this.restart()
    const rpcPort = this.settingsManager.getEngine().rpcPort
    return {
      ok: this.state === EngineState.Ready,
      previousRpcPort,
      rpcPort,
      status: this.getStatus(),
    }
  }

  private expectedProcess(): { binaryPath: string; args: string[] } | null {
    if (!this.binaryPath || this.lastStartArgs.length === 0) return null
    return { binaryPath: this.binaryPath, args: this.lastStartArgs }
  }

  private recordFailure(
    reason: EngineFailureReason,
    technicalMessage: string | null,
    probeCode?: string
  ): void {
    this.lastError = technicalMessage
    const occurredAt = Date.now()
    this.failure = {
      reason,
      occurredAt,
      technicalMessage,
      ...(probeCode && { probeCode }),
    }
    const payload: EngineFailurePayload = {
      incidentId: `engine:${occurredAt}:${this.failureSeq++}`,
      ...this.failure,
    }
    this.eventBus.emit(Events.EngineFailureOccurred, payload)
  }

  /**
   * Resolve once the engine is (or becomes) Ready; reject on Failed or after
   * `timeoutMs`. Used to gate task creation so cold-start requests wait for
   * the engine instead of hitting a not-yet-connected RPC socket. Always
   * removes its listener and clears its timer on settle.
   */
  async waitUntilReady(timeoutMs?: number): Promise<void> {
    if (this.state === EngineState.Failed || this.stopping) {
      throw new AppError(ErrorCode.EngineTimeout, 'engine unavailable')
    }
    if (this.state === EngineState.Ready) return
    const started = performance.now()
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const onState = (...args: unknown[]): void => {
        const next = args[0] as EngineState
        if (
          next !== EngineState.Ready &&
          next !== EngineState.Failed &&
          next !== EngineState.Stopped
        )
          return
        clearTimeout(timer)
        this.readyWaiters.delete(onState)
        this.eventBus.off(Events.EngineStateChanged, onState)
        if (next === EngineState.Ready) {
          resolve()
        } else {
          reject(
            new AppError(
              ErrorCode.EngineTimeout,
              'engine stopped or failed while waiting for ready'
            )
          )
        }
      }
      // Callers can arrive before the SQLite estimate or even before start().
      // Re-evaluate the shared deadline when the original timer fires.
      const checkDeadline = () => {
        const deadline =
          timeoutMs === undefined && this.state === EngineState.Starting
            ? this.readyDeadline
            : started + (timeoutMs ?? READY_GRACE_MS)
        const remaining = deadline - performance.now()
        if (remaining > 0) {
          timer = setTimeout(checkDeadline, Math.ceil(remaining))
          return
        }
        this.readyWaiters.delete(onState)
        this.eventBus.off(Events.EngineStateChanged, onState)
        reject(
          new AppError(
            ErrorCode.EngineTimeout,
            `engine not ready within ${Math.round(deadline - started)}ms`
          )
        )
      }
      this.readyWaiters.add(onState)
      this.eventBus.on(Events.EngineStateChanged, onState)
      checkDeadline()
    })
  }

  assertReady(): void {
    if (this.state !== EngineState.Ready) {
      throw new AppError(
        ErrorCode.EngineConnectionLost,
        `engine is not ready (${this.state})`
      )
    }
  }
}
