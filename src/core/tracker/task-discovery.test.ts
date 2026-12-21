import type { EngineAdapter } from '@core/engine/engine-adapter'
import { TaskInstancePhase, TaskStatus, TaskType } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import { discoveryCommand, discoveryQuery } from './task-discovery'

const input = {
  taskId: 'task-1',
  engineGid: 'gid-1',
  attemptId: '0000000000000001',
  trackerRevision: 1,
  trackers: ['http://127.0.0.1:8080/announce'],
}
function setup() {
  const task = makeDownloadTask({
    type: TaskType.Magnet,
    status: TaskStatus.FetchingMetadata,
  })
  const tasks = { getById: vi.fn(() => task) }
  const engine = {
    getMagnetResolution: vi.fn(async () => ({
      ...input,
      state: 'resolving',
      milestones: { admittedMs: 0 },
    })),
    getMagnetTrackers: vi.fn(async () => []),
    setMagnetTrackers: vi.fn(async () => {}),
  } as unknown as EngineAdapter
  const mutate = async <T>(_: readonly string[], action: () => Promise<T>) =>
    action()
  return { task, tasks, engine, mutate }
}
describe('task discovery', () => {
  it('does not invent a deadline for direct tasks and preserves the actual retry budget', async () => {
    const { tasks, task, engine } = setup()
    const read = discoveryQuery(tasks, engine, () => 600)
    expect(await read(input)).toMatchObject({ budgetMs: null, editable: true })
    task.instances = [
      {
        phase: TaskInstancePhase.MagnetMetadataResolution,
        gid: input.engineGid,
        uris: [],
        payload: { metadataTimeoutMultiplier: 2 },
      } as never,
    ]
    expect(await read(input)).toMatchObject({ budgetMs: 1200000 })
    expect(
      (await discoveryQuery(tasks, engine, () => 600, [])(input)).editable
    ).toBe(false)
  })
  it('checks exact server authorization and the owner again after an await', async () => {
    const { tasks, engine, task, mutate } = setup()
    await expect(
      discoveryCommand(tasks, engine, mutate, { allow: [] })(input)
    ).rejects.toThrow()
    const authorize = vi.fn(async () => {
      task.engineTaskId = 'other'
    })
    await expect(
      discoveryCommand(tasks, engine, mutate, {
        allow: input.trackers,
        authorize,
      })(input)
    ).rejects.toThrow()
    expect(engine.setMagnetTrackers).not.toHaveBeenCalled()
    task.engineTaskId = input.engineGid
    await discoveryCommand(tasks, engine, mutate, { allow: input.trackers })(
      input
    )
    expect(engine.setMagnetTrackers).toHaveBeenCalledWith(input)
  })
  it('rejects invalid addresses, private, upgraded and stale owners without pausing', async () => {
    const { task, engine, tasks, mutate } = setup()
    const change = discoveryCommand(tasks, engine, mutate)
    for (const url of [
      'udp://a',
      'file:///tmp/x',
      'https://a,b',
      'http://a\nb',
      'https://user:pwd@x',
    ]) {
      await expect(change({ ...input, trackers: [url] })).rejects.toThrow()
    }
    task.bt = { isPrivate: true } as never
    await expect(change(input)).rejects.toThrow()
    task.bt = undefined
    task.status = TaskStatus.MetadataReady
    await expect(change(input)).rejects.toThrow()
    expect(engine.setMagnetTrackers).not.toHaveBeenCalled()
  })
})
