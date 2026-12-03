import type { Aria2RawStatus } from '@core/engine/aria2/types'
import { TaskInstancePhase, TaskStatus, TaskType } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import { shouldSkipForPendingMagnetMetadata } from './metadata-task-filter'

function raw(gid = 'gid-1'): Aria2RawStatus {
  return {
    gid,
    status: 'active',
    totalLength: '0',
    completedLength: '0',
    uploadLength: '0',
    downloadSpeed: '0',
    uploadSpeed: '0',
    numSeeders: '0',
    seeder: 'false',
    connections: '0',
    errorCode: '',
    pieceLength: '0',
    numPieces: '0',
    dir: '/downloads',
    files: [],
  }
}

describe('shouldSkipForPendingMagnetMetadata', () => {
  const unknownOwner = { getByEngineTaskId: () => undefined }

  it('delegates raw status observation and skips pending metadata rows', () => {
    const status = raw()
    const tracker = { observe: vi.fn(() => true) }

    expect(
      shouldSkipForPendingMagnetMetadata(status, tracker, unknownOwner)
    ).toBe(true)
    expect(tracker.observe).toHaveBeenCalledWith(status)
  })

  it('does not skip rows the tracker does not own', () => {
    const status = raw()
    const tracker = { observe: vi.fn(() => false) }

    expect(
      shouldSkipForPendingMagnetMetadata(status, tracker, unknownOwner)
    ).toBe(false)
  })

  it('does not skip when no tracker exists yet', () => {
    expect(shouldSkipForPendingMagnetMetadata(raw(), null, unknownOwner)).toBe(
      false
    )
  })

  it('rejects a stale removed snapshot after a metadata timeout', () => {
    const task = makeDownloadTask({
      type: TaskType.Magnet,
      status: TaskStatus.Error,
      engineTaskId: 'gid-1',
    })
    const instance = {
      ...task.instances[0],
      gid: 'gid-1',
      phase: TaskInstancePhase.MagnetMetadataResolution,
    }
    const tasks = {
      getByEngineTaskId: () => ({ ...task, instances: [instance] }),
    }
    const snapshot = { ...raw(), status: 'removed' as const }
    expect(
      shouldSkipForPendingMagnetMetadata(
        snapshot,
        { observe: () => false },
        tasks
      )
    ).toBe(true)
    instance.phase = TaskInstancePhase.BtDownload
    expect(
      shouldSkipForPendingMagnetMetadata(
        snapshot,
        { observe: () => false },
        tasks
      )
    ).toBe(false)
  })
})
