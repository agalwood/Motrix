import path from 'node:path'
import {
  type DownloadTask,
  makeDefaultBtExtension,
  makeDownloadTask,
  TaskInstancePhase,
  TaskKind,
  TaskStatus,
  TaskType,
  TransitionPhase,
} from '@shared/types/task'
import { describe, expect, it } from 'vitest'
import {
  inspectBtDuplicate,
  normalizeBtInfoHash,
  reservedBtFinalNames,
  withBtOutputAdmission,
  withBtOutputAdmissions,
} from './bt-duplicate-policy'

const INFO_HASH = 'a03e3f9a05341aa336e9d9d3f06b33cddafe0bdc'

function btTask(
  overrides: Partial<DownloadTask> & Pick<DownloadTask, 'id' | 'status'>
): DownloadTask {
  const saveDir = overrides.saveDir ?? '/downloads'
  const finalName = overrides.finalName ?? 'sample-data'
  const now = 1
  return makeDownloadTask({
    ...overrides,
    id: overrides.id,
    engineTaskId: `${overrides.id}-gid`,
    name: finalName,
    kind: TaskKind.Bt,
    type: overrides.type ?? TaskType.Bt,
    status: overrides.status,
    saveDir,
    createdAt: now,
    updatedAt: now,
    filename: finalName,
    diskPath: overrides.diskPath ?? path.join(saveDir, '.motrix', overrides.id),
    finalPath: overrides.finalPath ?? path.join(saveDir, finalName),
    finalName,
    infoHash: INFO_HASH,
    bt: makeDefaultBtExtension({ selectedFiles: [0, 2] }),
    source: 'user',
    sourceMeta: null,
    instances: [
      {
        instanceId: `primary:${overrides.id}`,
        motrixId: overrides.id,
        gid: `${overrides.id}-gid`,
        phase:
          overrides.type === TaskType.Magnet
            ? TaskInstancePhase.MagnetMetadataResolution
            : TaskInstancePhase.BtDownload,
        status: overrides.status,
        progress: 0,
        totalBytes: 0,
        downloadedBytes: 0,
        uploadedBytes: 0,
        diskPath:
          overrides.diskPath ?? path.join(saveDir, '.motrix', overrides.id),
        transitionPhase: TransitionPhase.Idle,
        uris: [],
        uriHash: null,
        payload: {},
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

describe('inspectBtDuplicate', () => {
  it.each([
    'untouched',
    'has-gid',
    'intent',
    'malformed',
    'activating',
  ] as const)(
    'handles an imported BT %s record without dropping output reservations',
    (state) => {
      const task = btTask({ id: 'imported', status: TaskStatus.Paused })
      task.engineTaskId = ''
      task.instances[0].gid = state === 'has-gid' ? '0123456789abcdef' : null
      task.instances[0].payload = {
        legacyImport:
          state === 'malformed'
            ? { version: 1 }
            : {
                version: 1,
                sourceId: 'source',
                itemKey: 'item',
                activation: state === 'activating' ? 'activating' : 'inactive',
                storagePolicy: 'legacy-read-only',
                reason: 'verification-required',
                selectionKnown: true,
                selectedFiles: [0, 2],
              },
        ...(state === 'intent'
          ? { legacyBtActivation: { stage: 'create-uncertain' } }
          : {}),
      }
      const request = {
        infoHash: INFO_HASH,
        saveDir: '/fresh-copy',
        selectedFiles: [0, 2],
        duplicatePolicy: 'reuse' as const,
      }
      expect(inspectBtDuplicate([task], request).action).toBe(
        state === 'untouched' ? 'create' : 'conflict'
      )
      if (state === 'untouched') {
        expect(
          inspectBtDuplicate([task], { ...request, saveDir: '/downloads' })
            .action
        ).toBe('conflict')
      }
      expect(reservedBtFinalNames([task], '/downloads')).toContain(
        task.finalName
      )
    }
  )

  it('reuses an exact active task without starting another info hash owner', () => {
    const task = btTask({ id: 'seed', status: TaskStatus.Seeding })

    expect(
      inspectBtDuplicate([task], {
        infoHash: INFO_HASH.toUpperCase(),
        saveDir: '/downloads',
        selectedFiles: [2, 0, 2],
        duplicatePolicy: 'reuse',
      })
    ).toEqual({ action: 'reuse', task, recheck: false })
  })

  it('reuses a completed task through an integrity recheck', () => {
    const task = btTask({ id: 'done', status: TaskStatus.Completed })

    expect(
      inspectBtDuplicate([task], {
        infoHash: INFO_HASH,
        saveDir: '/downloads',
        selectedFiles: [0, 2],
        duplicatePolicy: 'reuse',
      })
    ).toEqual({ action: 'reuse', task, recheck: true })
  })

  it('does not recheck a terminal duplicate while a legacy live owner exists', () => {
    const completed = btTask({ id: 'done', status: TaskStatus.Completed })
    const active = btTask({
      id: 'active-other-dir',
      status: TaskStatus.Downloading,
      saveDir: '/other',
      finalPath: '/other/sample-data',
    })

    expect(
      inspectBtDuplicate([completed, active], {
        infoHash: INFO_HASH,
        saveDir: '/downloads',
        selectedFiles: [0, 2],
        duplicatePolicy: 'reuse',
      })
    ).toMatchObject({
      action: 'conflict',
      conflict: {
        reason: 'active-info-hash',
        existingTaskId: active.id,
        canCreateCopy: false,
      },
    })
  })

  it('requires an explicit copy for a different selection in one directory', () => {
    const task = btTask({ id: 'done', status: TaskStatus.Completed })

    const result = inspectBtDuplicate([task], {
      infoHash: INFO_HASH,
      saveDir: '/downloads',
      selectedFiles: [1],
      duplicatePolicy: 'reuse',
    })

    expect(result).toMatchObject({
      action: 'conflict',
      conflict: {
        reason: 'selection-mismatch',
        existingTaskId: 'done',
        canCreateCopy: true,
      },
    })
  })

  it('blocks an independent copy while aria2 has the info hash registered', () => {
    const task = btTask({
      id: 'active-other-dir',
      status: TaskStatus.Downloading,
      saveDir: '/other',
      finalPath: '/other/sample-data',
    })

    const result = inspectBtDuplicate([task], {
      infoHash: INFO_HASH,
      saveDir: '/downloads',
      selectedFiles: [0, 2],
      duplicatePolicy: 'create-copy',
    })

    expect(result).toMatchObject({
      action: 'conflict',
      conflict: { reason: 'active-info-hash', canCreateCopy: false },
    })
  })

  it('treats an Error owner as registered until retry or removal cleans it', () => {
    const task = btTask({
      id: 'quarantined-error',
      status: TaskStatus.Error,
      saveDir: '/other',
      finalPath: '/other/sample-data',
    })

    expect(
      inspectBtDuplicate([task], {
        infoHash: INFO_HASH,
        saveDir: '/downloads',
        selectedFiles: [0, 2],
        duplicatePolicy: 'create-copy',
      })
    ).toMatchObject({
      action: 'conflict',
      conflict: { reason: 'active-info-hash', canCreateCopy: false },
    })
  })

  it('allows the same content in a different directory after it is terminal', () => {
    const task = btTask({
      id: 'done-other-dir',
      status: TaskStatus.Completed,
      saveDir: '/other',
      finalPath: '/other/sample-data',
    })

    expect(
      inspectBtDuplicate([task], {
        infoHash: INFO_HASH,
        saveDir: '/downloads',
        selectedFiles: [0, 2],
        duplicatePolicy: 'reuse',
      })
    ).toEqual({ action: 'create' })
  })

  it('allows a different directory after metadata-only aria2 cleanup', () => {
    const task = btTask({
      id: 'metadata-ready-other-dir',
      status: TaskStatus.MetadataReady,
      type: TaskType.Magnet,
      saveDir: '/other',
      finalName: '',
      finalPath: '/other',
    })

    expect(
      inspectBtDuplicate([task], {
        infoHash: INFO_HASH,
        saveDir: '/downloads',
        selectedFiles: [0, 2],
        duplicatePolicy: 'reuse',
      })
    ).toEqual({ action: 'create' })
  })
})

it('reserves final names that are still hidden in indexed workspaces', () => {
  const task = btTask({ id: 'hidden', status: TaskStatus.Downloading })
  expect(reservedBtFinalNames([task], '/downloads')).toEqual(['sample-data'])
})

it('does not reserve a removed local filename from an HTTP history record', () => {
  const task = btTask({
    id: 'http-history',
    status: TaskStatus.Completed,
    type: TaskType.Http,
  })

  expect(reservedBtFinalNames([task], '/downloads')).toEqual([])
})

it('normalizes base32 BTIH values to the canonical hexadecimal identity', () => {
  expect(normalizeBtInfoHash('UA7D7GQFGQNKGNXJ3HJ7A2ZTZXNP4C64')).toBe(
    INFO_HASH
  )
})

it('reserves all failed magnet targets even outside the original save root', () => {
  const task = btTask({
    id: 'partial',
    status: TaskStatus.MetadataReady,
    type: TaskType.Magnet,
  })
  task.instances[0].payload = {
    btOutputReservation: { finalPath: '/new/current', infoHash: INFO_HASH },
    btOutputReservations: [
      { finalPath: '/old/earlier', infoHash: INFO_HASH, multiFile: true },
      { finalPath: '/new/current', infoHash: INFO_HASH, multiFile: false },
    ],
  }
  expect(reservedBtFinalNames([task], '/new')).toEqual([
    'current',
    'current.aria2',
  ])
  expect(reservedBtFinalNames([task], '/old')).toEqual([
    'earlier',
    'earlier.aria2',
  ])
  expect(reservedBtFinalNames([task], '/new', task.id)).toEqual([])
})

describe('hierarchical output admission', () => {
  it('blocks creation beneath either directory of a move and allows unrelated directories', async () => {
    const hold = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const events: string[] = []
    const move = withBtOutputAdmissions(['/source', '/target'], async () => {
      events.push('move')
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    const child = withBtOutputAdmission('/source/torrent/subdir', async () => {
      events.push('child')
    })
    const target = withBtOutputAdmission('/target/torrent', async () => {
      events.push('target')
    })
    await withBtOutputAdmission('/unrelated', async () => {
      events.push('unrelated')
    })
    expect(events).toEqual(['move', 'unrelated'])
    hold.resolve()
    await Promise.all([move, child, target])
    expect(events).toEqual(['move', 'unrelated', 'child', 'target'])
  })

  it('serializes reverse moves without acquiring directories in opposite orders', async () => {
    const events: number[] = []
    await Promise.all([
      withBtOutputAdmissions(['/a', '/b'], async () => {
        events.push(1)
      }),
      withBtOutputAdmissions(['/b', '/a'], async () => {
        events.push(2)
      }),
    ])
    expect(events).toEqual([1, 2])
  })
})
