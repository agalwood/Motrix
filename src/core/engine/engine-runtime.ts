import { AppError, ErrorCode } from '@shared/errors'
import type { EngineConnectionSnapshot } from '@shared/schemas/engine-connection'
import type {
  EngineFeatureReport,
  EngineProcessInfo,
} from '@shared/types/engine'
import type { EngineSettings } from '@shared/types/settings'
import type { DownloadProxyOptions } from '../proxy/serializers'
import type { DirectResourceMetadataProfile } from './engine-adapter'

export interface EngineRuntimeControl {
  getFeatureReport(): EngineFeatureReport
  applySettings(
    settings: EngineSettings,
    previous?: EngineSettings
  ): Promise<void>
  setSpeedLimits(limits: { download: number; upload: number }): Promise<void>
  setDefaultSaveDirectory(directory: string): Promise<void>
  setDownloadProxy(proxy: DownloadProxyOptions | null): Promise<void>
  connect(): Promise<void>
  setFeatureReport(report: EngineFeatureReport): void
  inspectDirectResourceMetadataProfile(): Promise<DirectResourceMetadataProfile | null>
  setDirectResourceMetadataProfile(
    profile: DirectResourceMetadataProfile | null
  ): void
}

export interface EngineConnectOptions {
  timeoutMs?: number
  retryIntervalMs?: number
  signal?: AbortSignal
}

export interface EngineConnection {
  connect(port: number, options?: EngineConnectOptions): Promise<void>
  finishStartup(): void
  disconnect(): void
  setSecret(secret: string): void
  healthCheck(): Promise<void>
  getConnectionStatus(): EngineConnectionSnapshot
}

export interface ExpectedEngineProcess {
  binaryPath: string
  args: string[]
}
export interface EngineProcess {
  onError: ((error: Error) => void) | null
  drainStartupOutput(): Promise<void>
  onExit: ((code: number | null, signal: string | null) => void) | null
  probe(binaryPath: string): Promise<EngineFeatureReport>
  spawn(
    binaryPath: string,
    args: string[],
    env?: NodeJS.ProcessEnv
  ): Promise<void>
  isRunning(): boolean
  getPid(): number | null
  getRecentStderr(): string
  gracefulStop(timeout?: number): Promise<void>
  inspectPort(
    port: number,
    expected: ExpectedEngineProcess
  ): Promise<EngineProcessInfo | null>
  forceTerminateVerified(
    pid: number,
    port: number,
    expected: ExpectedEngineProcess
  ): Promise<void>
}

export interface EngineConfiguration {
  readonly startupTimingPath?: string
  prepare(): Promise<void>
  buildStartupArgs(
    settings: EngineSettings,
    limits: { download: number; upload: number },
    directory: string
  ): string[]
  migrateSession?(
    binaryPath: string,
    settings: EngineSettings,
    directory: string,
    signal?: AbortSignal
  ): Promise<void>
}
export interface EngineTrust {
  prepareEnvironment(): Promise<NodeJS.ProcessEnv | undefined>
}

export class EngineProbeError extends AppError {
  constructor(
    readonly probeCode: string,
    message: string,
    cause?: unknown
  ) {
    super(ErrorCode.EngineStartFailed, message, cause)
  }
}
