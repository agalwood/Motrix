import type { Aria2RpcClient } from '@core/engine/aria2/aria2-rpc-client'
import type {
  MotrixDatabase,
  TaskFileRow,
  TaskInstanceRow,
  TaskRow,
  TaskWithInstances,
  TaskWithInstancesAndFiles,
} from '@core/session/motrix-database'
import type { SettingsManager } from '@core/settings/settings-manager'
import { TaskInstancePhase } from '@shared/types/task'
import { vi } from 'vitest'
import { type AllSettingsOverrides, makeAppSettings } from './settings'

/**
 * 创建内存版 MotrixDatabase Mock，覆盖任务、实例与文件表的完整读写语义。
 */
export function createMockMotrixDb(
  overrides: Partial<Record<keyof MotrixDatabase, unknown>> = {}
): MotrixDatabase {
  const tasks = new Map<string, TaskRow>()
  const instances = new Map<string, TaskInstanceRow[]>()
  const fileStore = new Map<string, TaskFileRow[]>()

  const allTasks = () =>
    [...tasks.values()].map((task) => ({
      task,
      instances: instances.get(task.motrixId) ?? [],
    }))
  const api = {
    init: vi.fn(),
    close: vi.fn(),
    saveTaskWithInstances: vi.fn((payload: TaskWithInstances) => {
      tasks.set(payload.task.motrixId, payload.task)
      instances.set(payload.task.motrixId, payload.instances)
    }),
    saveTaskWithInstancesAndFiles: vi.fn(
      (payload: TaskWithInstancesAndFiles) => {
        tasks.set(payload.task.motrixId, payload.task)
        instances.set(payload.task.motrixId, payload.instances)
        fileStore.set(payload.task.motrixId, payload.files)
      }
    ),
    persistTaskWithPluginMetadata: vi.fn(
      (payload: TaskWithInstances, _operations: readonly unknown[]) => {
        tasks.set(payload.task.motrixId, payload.task)
        instances.set(payload.task.motrixId, payload.instances)
      }
    ),
    saveTasksBatch: vi.fn((rows: TaskWithInstances[]) => {
      for (const row of rows) {
        tasks.set(row.task.motrixId, row.task)
        instances.set(row.task.motrixId, row.instances)
      }
    }),
    persistTaskWithOccurrence: vi.fn(
      (payload: TaskWithInstances, _occurrence: unknown) => {
        tasks.set(payload.task.motrixId, payload.task)
        instances.set(payload.task.motrixId, payload.instances)
      }
    ),
    commitTerminalHookBoundary: vi.fn(() => ({
      admitted: 0,
      duplicates: 0,
      rejected: 0,
      results: [],
    })),
    getAllTasks: vi.fn(allTasks),
    listRecoveryCandidates: vi.fn(
      (id: string, metadataId: string, hash: string) =>
        allTasks().filter(
          ({ task, instances }) =>
            instances.some((i) => i.gid === id || i.gid === metadataId) ||
            (task.torrentMetaPath && task.infoHash?.toLowerCase() === hash)
        )
    ),
    listMagnetMetadataTasks: vi.fn(() =>
      allTasks().filter(({ instances }) =>
        instances.some(
          (i) => i.phase === TaskInstancePhase.MagnetMetadataResolution && i.gid
        )
      )
    ),
    getTask: vi.fn((motrixId: string) => {
      const task = tasks.get(motrixId)
      if (!task) return null
      return { task, instances: instances.get(motrixId) ?? [] }
    }),
    listBridgeTasks: vi.fn(() => [] as TaskWithInstances[]),
    deleteTask: vi.fn((motrixId: string) => {
      tasks.delete(motrixId)
      instances.delete(motrixId)
      fileStore.delete(motrixId)
    }),
    deleteTasks: vi.fn((motrixIds: readonly string[]) => {
      for (const motrixId of motrixIds) {
        tasks.delete(motrixId)
        instances.delete(motrixId)
        fileStore.delete(motrixId)
      }
    }),
    replaceInstances: vi.fn((motrixId: string, rows: TaskInstanceRow[]) => {
      instances.set(motrixId, rows)
    }),
    deleteInstance: vi.fn((instanceId: string) => {
      for (const [motrixId, list] of instances.entries()) {
        instances.set(
          motrixId,
          list.filter((item) => item.instanceId !== instanceId)
        )
      }
    }),
    replaceTaskFiles: vi.fn((motrixId: string, files: TaskFileRow[]) => {
      fileStore.set(motrixId, files)
    }),
    getTaskFiles: vi.fn((motrixId: string) => fileStore.get(motrixId) ?? []),
    ...overrides,
  }

  return api as unknown as MotrixDatabase
}

/** 创建常用的 Aria2RpcClient Mock，支持按需覆盖任意 RPC 方法。 */
export function createMockAria2Rpc(
  overrides: Partial<Record<keyof Aria2RpcClient, unknown>> = {}
): Aria2RpcClient {
  const api = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn(() => true),
    addUri: vi.fn(async () => 'gid-1'),
    addUriWithCookies: vi.fn(async () => 'gid-1'),
    addTorrent: vi.fn(async () => 'gid-bt-1'),
    addMetalink: vi.fn(async () => ['gid-ml-1']),
    pause: vi.fn(async () => 'gid-1'),
    forcePause: vi.fn(async () => 'gid-1'),
    pauseAll: vi.fn(async () => 'OK'),
    unpause: vi.fn(async () => 'gid-1'),
    unpauseAll: vi.fn(async () => 'OK'),
    remove: vi.fn(async () => 'gid-1'),
    forceRemove: vi.fn(async () => 'gid-1'),
    removeDownloadResult: vi.fn(async () => 'OK'),
    changePosition: vi.fn(async () => 0),
    multicall: vi.fn(async () => []),
    multicallSettled: vi.fn(async () => []),
    tellStatus: vi.fn(async () => ({})),
    tellActive: vi.fn(async () => []),
    tellWaiting: vi.fn(async () => []),
    tellStopped: vi.fn(async () => []),
    getFiles: vi.fn(async () => []),
    getPeers: vi.fn(async () => []),
    getOption: vi.fn(async () => ({})),
    getGlobalOption: vi.fn(async () => ({})),
    changeOption: vi.fn(async () => 'OK'),
    changeGlobalOption: vi.fn(async () => 'OK'),
    getGlobalStat: vi.fn(async () => ({
      downloadSpeed: '0',
      uploadSpeed: '0',
      numActive: '0',
      numWaiting: '0',
      numStopped: '0',
      numStoppedTotal: '0',
    })),
    getVersion: vi.fn(async () => ({
      version: '1.37.0',
      enabledFeatures: [],
    })),
    listMethods: vi.fn(async () => []),
    getHttpRetryStatusV1: vi.fn(),
    retryHttpDownloadV1: vi.fn(),
    getDownloadResultCount: vi.fn(),
    getCheckpointStatus: vi.fn(),
    searchDownloadResult: vi.fn(),
    exportSession: vi.fn(),
    requeueDownloadResult: vi.fn(),
    saveSession: vi.fn(async () => 'OK'),
    shutdown: vi.fn(async () => 'OK'),
    forceShutdown: vi.fn(async () => 'OK'),
    onDownloadStart: vi.fn(() => () => undefined),
    onDownloadPause: vi.fn(() => () => undefined),
    onDownloadComplete: vi.fn(() => () => undefined),
    onDownloadStop: vi.fn(() => () => undefined),
    onDownloadError: vi.fn(() => () => undefined),
    onBtDownloadComplete: vi.fn(() => () => undefined),
    onTaskMetadataChanged: vi.fn(() => () => undefined),
    ...overrides,
  }

  return api as unknown as Aria2RpcClient
}

/**
 * 创建基于默认完整配置的 SettingsManager Mock，支持按区块覆盖配置与方法。
 */
export function createMockSettingsManager(
  overrides: AllSettingsOverrides = {},
  methodOverrides: Partial<Record<keyof SettingsManager, unknown>> = {}
): SettingsManager {
  const settings = makeAppSettings(overrides)
  const api = {
    get: vi.fn(() => settings),
    getApp: vi.fn(() => settings.app),
    getEngine: vi.fn(() => settings.engine),
    getOnboarding: vi.fn(() => settings.onboarding),
    getProxy: vi.fn(() => settings.proxy),
    getNat: vi.fn(() => settings.nat),
    getTracker: vi.fn(() => settings.tracker),
    getGeoip: vi.fn(() => settings.geoip),
    getBridge: vi.fn(() => settings.bridge),
    getMedia: vi.fn(() => settings.media),
    getDashboard: vi.fn(() => settings.dashboard),
    getSpeedLimit: vi.fn(() => settings.speedLimit),
    getPlugins: vi.fn(() => settings.plugins),
    update: vi.fn(),
    ...methodOverrides,
  }
  return api as unknown as SettingsManager
}
