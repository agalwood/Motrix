import type { BtTransferSettings } from '@shared/schemas/bt-transfer-policy'
import {
  type DownloadTask,
  makeDefaultBtExtension,
  type TaskFile,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { makeInstanceRow } from '@test-utils/task-rows'
import { describe, expect, it, vi } from 'vitest'
import {
  btReplayPolicy,
  createGetBtTransferPolicyHandler,
  createSetBtTransferPolicyHandler,
  withBtTransferPolicy,
} from './bt-transfer-policy'
import { slimTaskForBroadcast } from './slim-task-for-broadcast'

const target = { taskId: 't', engineTaskId: 'g' }
const request = {
  ...target,
  change: { kind: 'priority', indices: [2], priority: 7 },
}
const settings: BtTransferSettings = {
  scheduler: 'sequential',
  diskTier: 'ssd',
  canResetDisk: true,
}
const files: TaskFile[] = [
  {
    index: 0,
    path: 'a',
    size: 1,
    selected: false,
    completedBytes: 0,
    priority: -1,
  },
  {
    index: 1,
    path: 'pad',
    size: 1,
    selected: false,
    completedBytes: 0,
    padding: true,
    priority: -1,
  },
  {
    index: 2,
    path: 'b',
    size: 1,
    selected: true,
    completedBytes: 0,
    priority: 7,
  },
]

function setup() {
  let task = makeDownloadTask({
    id: 't',
    engineTaskId: 'g',
    type: TaskType.Bt,
    kind: TaskKind.Bt,
    bt: makeDefaultBtExtension({ selectedFiles: [0] }),
    instances: [
      {
        ...makeInstanceRow('i', 't', 'g', TaskInstancePhase.BtDownload),
        payload: { webSeeds: ['https://example.test'] },
      },
    ],
  })
  const deps = {
    taskManager: {
      getById: () => task,
      set: vi.fn((_id: string, next: DownloadTask) => {
        task = next
      }),
    },
    runTaskMutation: async <T>(_ids: readonly string[], op: () => Promise<T>) =>
      op(),
    engine: {
      getTaskFiles: vi.fn(async () => files),
      getBtTransferSettings: vi.fn(async () => settings),
      changeBtTransferSettings: vi.fn(async () => undefined),
    },
    authorizeTaskWrite: vi.fn(async () => undefined),
    persistTask: vi.fn(async () => undefined),
    persistTaskFiles: vi.fn(async () => undefined),
    publishTaskUpdate: vi.fn(),
    publishFiles: vi.fn(),
  }
  return {
    deps,
    task,
    get: createGetBtTransferPolicyHandler(deps),
    set: createSetBtTransferPolicyHandler(deps),
  }
}

describe('BT transfer settings', () => {
  it('persists native selection and elevated priority together after a lost response', async () => {
    const { deps, set, get } = setup()
    expect(await get(target)).toEqual(settings)
    deps.engine.changeBtTransferSettings.mockRejectedValueOnce(
      new Error('lost reply')
    )
    await expect(set(request)).resolves.toEqual(settings)
    const updated = deps.taskManager.getById()
    expect(updated.bt?.selectedFiles).toEqual([2])
    expect(deps.persistTaskFiles).toHaveBeenCalledWith(updated, files)
    expect(deps.publishFiles).toHaveBeenCalledWith('t')
    expect(btReplayPolicy(updated)).toEqual({
      transferPolicy: {
        scheduler: 'sequential',
        diskTier: 'ssd',
        priorities: [[2, 7]],
      },
    })
    expect(slimTaskForBroadcast(updated).instances[0].payload).toEqual({
      webSeeds: ['https://example.test'],
    })
    expect(updated.instances[0].payload.btTransferPolicy).toBeDefined()
    const reset = withBtTransferPolicy(
      updated,
      [
        { ...files[0], selected: true, priority: 0 },
        { ...files[2], selected: false, priority: -1 },
      ],
      { ...settings, scheduler: 'rarest', diskTier: 'auto' }
    )
    expect(btReplayPolicy(reset)).toEqual({})
    expect(reset.bt?.selectedFiles).toEqual([0])
  })

  it('accepts an upgraded direct magnet only after the payload is bound', async () => {
    const { task, get } = setup()
    task.type = TaskType.Magnet
    await expect(get(target)).rejects.toThrow()
    task.fileCount = 2
    task.diskPath = '/downloads/payload'
    task.finalName = 'payload'
    await expect(get(target)).resolves.toEqual(settings)
    task.instances[0].phase = TaskInstancePhase.MagnetMetadataResolution
    await expect(get(target)).rejects.toThrow()
  })

  it('writes the task alone on a disk edit and checks the native echo', async () => {
    const { deps, set } = setup()
    await set({ ...target, change: { kind: 'disk', diskTier: 'ssd' } })
    expect(deps.persistTask).toHaveBeenCalledTimes(1)
    expect(deps.engine.getTaskFiles).not.toHaveBeenCalled()
    await expect(
      set({ ...target, change: { kind: 'scheduler', scheduler: 'rarest' } })
    ).rejects.toThrow()
    expect(deps.persistTask).toHaveBeenCalledTimes(1)
  })

  it('rejects stale owners, inactive metadata, unauthorized changes and invalid file sets', async () => {
    const { task, deps, get, set } = setup()
    await expect(get({ ...target, engineTaskId: 'old' })).rejects.toThrow()
    await expect(set({ ...request, engineTaskId: 'old' })).rejects.toThrow()
    await expect(
      set({ ...request, change: { ...request.change, indices: [2, 2] } })
    ).rejects.toThrow()
    await expect(
      set({ ...request, change: { ...request.change, priority: 8 } })
    ).rejects.toThrow()
    await expect(
      set({ ...request, change: { kind: 'scheduler', scheduler: 'streaming' } })
    ).rejects.toThrow()
    task.status = TaskStatus.MetadataReady
    await expect(set(request)).rejects.toThrow()
    task.status = TaskStatus.Downloading
    deps.authorizeTaskWrite.mockRejectedValueOnce(new Error('read only'))
    await expect(set(request)).rejects.toThrow('read only')
    deps.authorizeTaskWrite.mockImplementationOnce(async () => {
      task.engineTaskId = 'replacement'
    })
    await expect(set(request)).rejects.toThrow()
    expect(deps.engine.changeBtTransferSettings).not.toHaveBeenCalled()
  })

  it('does not acknowledge a refused priority or stale readback', async () => {
    const { deps, set } = setup()
    await expect(
      set({ ...request, change: { ...request.change, indices: [0] } })
    ).rejects.toThrow()
    await expect(
      set({ ...request, change: { ...request.change, indices: [1] } })
    ).rejects.toThrow()
    expect(deps.persistTaskFiles).not.toHaveBeenCalled()
    expect(deps.publishFiles).not.toHaveBeenCalled()
  })

  it('reports a persistence failure but keeps the native state available for a later save', async () => {
    const { deps, set } = setup()
    deps.persistTaskFiles.mockRejectedValueOnce(
      new Error('database unavailable')
    )
    await expect(set(request)).rejects.toThrow('database unavailable')
    expect(deps.taskManager.getById().bt?.selectedFiles).toEqual([2])
    expect(deps.publishFiles).toHaveBeenCalledWith('t')
  })

  it('retains unrelated polling changes that arrived during persistence', async () => {
    const { deps, task, set } = setup()
    deps.persistTaskFiles.mockImplementationOnce(async () => {
      deps.taskManager.set(task.id, { ...task, downloadedBytes: 1234 })
    })
    await set(request)
    expect(deps.taskManager.getById().downloadedBytes).toBe(1234)
    expect(deps.taskManager.getById().bt?.selectedFiles).toEqual([2])
  })
})
