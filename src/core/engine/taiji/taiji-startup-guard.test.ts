import { TaskInstancePhase, TaskKind } from '@shared/types/task'
import { makeInstanceRow, makeTaskRow } from '@test-utils/task-rows'
import { describe, expect, it, vi } from 'vitest'
import { TaijiStartupGuard } from './taiji-startup-guard'

const first = '0000000000000001'
const second = '0000000000000002'
function fixture() {
  const completed = new Set<string>()
  const held = new Set<string>()
  const rpc = {
    getNativeCapabilities: vi.fn().mockResolvedValue({ rpcExtensions: [] }),
    listStartupTasks: vi.fn(),
    discardStartupTask: vi.fn().mockResolvedValue(undefined),
    releaseStartupTasks: vi.fn().mockResolvedValue(undefined),
    getGlobalOption: vi.fn().mockResolvedValue({
      'motrix-startup-tasks': JSON.stringify([
        [first, true],
        [second, true],
      ]),
    }),
    tellStatus: vi.fn().mockResolvedValue({ status: 'paused' }),
    forceRemove: vi.fn().mockResolvedValue(first),
    changeGlobalOption: vi.fn().mockResolvedValue('OK'),
  }
  const removeResult = vi.fn().mockResolvedValue(undefined)
  const authorizeResume = vi.fn().mockResolvedValue(true)
  return {
    completed,
    held,
    rpc,
    removeResult,
    authorizeResume,
    guard: new TaijiStartupGuard({
      createTaskReader: () => () => ({ completed, held, owners: new Map() }),
      rpc,
      removeResult,
      authorizeResume,
    }),
  }
}
describe('taiji startup authorization', () => {
  it.each(['different', 'missing', 'wrong-gid', 'timeout', 'matching'])(
    'checks native BT ownership before thawing a held queue (%s)',
    async (mode) => {
      const f = fixture()
      const task = makeTaskRow('original', TaskKind.Bt)
      task.infoHash = 'a'.repeat(64)
      const instance = makeInstanceRow(
        'primary',
        'original',
        first,
        TaskInstancePhase.BtDownload
      )
      const owners = new Map([[first, { task, instances: [instance] }]])
      if (mode === 'timeout')
        f.rpc.tellStatus.mockRejectedValue(new Error('timeout'))
      else
        f.rpc.tellStatus.mockResolvedValue({
          gid: mode === 'wrong-gid' ? second : first,
          infoHash:
            mode === 'missing'
              ? undefined
              : mode === 'different'
                ? 'a'.repeat(40)
                : task.infoHash,
        })
      const guard = new TaijiStartupGuard({
        rpc: f.rpc,
        removeResult: f.removeResult,
        createTaskReader: () => () => ({
          completed: f.completed,
          held: f.held,
          owners,
        }),
      })
      await (await guard.prepare([])).reconcile(() => false)
      expect(f.rpc.tellStatus).toHaveBeenCalledExactlyOnceWith(first, [
        'gid',
        'infoHash',
      ])
      expect(f.rpc.changeGlobalOption).toHaveBeenCalledWith({
        'motrix-release-startup': JSON.stringify(
          mode === 'matching' ? [first, second] : [second]
        ),
      })
      expect(f.removeResult).not.toHaveBeenCalled()
    }
  )

  it('keeps every remaining task frozen if a completed-task purge fails', async () => {
    const f = fixture()
    f.completed.add(first)
    f.removeResult.mockRejectedValue(new Error('disk failure'))
    await expect(
      (await f.guard.prepare([])).reconcile(() => false)
    ).rejects.toThrow('disk failure')
    expect(f.rpc.changeGlobalOption).not.toHaveBeenCalled()
  })
  it('does not release unauthorized or newly held tasks', async () => {
    const f = fixture()
    f.authorizeResume.mockImplementation(async (gid) => {
      if (gid === second) f.held.add(second)
      return gid === second
    })
    await (await f.guard.prepare([])).reconcile(() => false)
    expect(f.rpc.changeGlobalOption).toHaveBeenCalledWith({
      'motrix-release-startup': '[]',
    })
  })
  it('purges durable terminal rows even if they are absent from the live status window', async () => {
    const f = fixture()
    f.completed.add(first)
    f.rpc.tellStatus.mockRejectedValue(new Error(`GID ${first} is not found`))
    await (await f.guard.prepare([])).reconcile(() => false)
    expect(f.removeResult).toHaveBeenCalledWith(first)
    expect(f.rpc.forceRemove).not.toHaveBeenCalled()
    expect(f.rpc.changeGlobalOption).toHaveBeenCalledWith({
      'motrix-release-startup': JSON.stringify([second]),
    })
  })
  it('rejects a daemon without the startup hold contract', async () => {
    const f = fixture()
    f.rpc.getGlobalOption.mockResolvedValue({})
    await expect(
      (await f.guard.prepare([])).reconcile(() => false)
    ).rejects.toThrow()
    expect(f.rpc.changeGlobalOption).not.toHaveBeenCalled()
  })
  it('finishes reading one native session before discarding and authorizing held owners', async () => {
    const f = fixture()
    f.rpc.getNativeCapabilities.mockResolvedValue({
      rpcExtensions: [
        'taiji.listStartupTasks',
        'taiji.releaseStartupTasks',
        'taiji.discardStartupTask',
      ],
    })
    const sessionId = 'a'.repeat(32)
    f.rpc.listStartupTasks
      .mockResolvedValueOnce({
        sessionId,
        holdEnabled: true,
        tasks: [{ gid: first, resume: true }],
        nextAfter: first,
      })
      .mockResolvedValueOnce({
        sessionId,
        holdEnabled: true,
        tasks: [{ gid: second, resume: true }],
        nextAfter: null,
      })
    f.completed.add(first)
    await (await f.guard.prepare([])).reconcile(() => false)
    expect(f.rpc.listStartupTasks.mock.calls).toEqual([[undefined], [first]])
    expect(f.rpc.discardStartupTask).toHaveBeenCalledWith(sessionId, first)
    expect(f.rpc.releaseStartupTasks).toHaveBeenCalledWith(sessionId, [second])
    expect(f.rpc.changeGlobalOption).not.toHaveBeenCalled()
    expect(f.rpc.forceRemove).not.toHaveBeenCalled()
  })

  it('fails closed if the daemon changes between pages', async () => {
    const f = fixture()
    f.rpc.getNativeCapabilities.mockResolvedValue({
      rpcExtensions: [
        'taiji.listStartupTasks',
        'taiji.releaseStartupTasks',
        'taiji.discardStartupTask',
      ],
    })
    f.rpc.listStartupTasks
      .mockResolvedValueOnce({
        sessionId: 'a'.repeat(32),
        holdEnabled: true,
        tasks: [{ gid: first, resume: true }],
        nextAfter: first,
      })
      .mockResolvedValueOnce({
        sessionId: 'b'.repeat(32),
        holdEnabled: true,
        tasks: [],
        nextAfter: null,
      })
    await expect(
      (await f.guard.prepare([])).reconcile(() => false)
    ).rejects.toThrow('session changed')
    expect(f.rpc.discardStartupTask).not.toHaveBeenCalled()
    expect(f.rpc.releaseStartupTasks).not.toHaveBeenCalled()
    expect(f.rpc.getGlobalOption).not.toHaveBeenCalled()
  })

  it('refuses an incomplete native contract before authorizing any task', async () => {
    const f = fixture()
    f.rpc.getNativeCapabilities.mockResolvedValue({
      rpcExtensions: ['taiji.listStartupTasks'],
    })
    await expect(
      (await f.guard.prepare([])).reconcile(() => false)
    ).rejects.toThrow('Incomplete')
    expect(f.rpc.getGlobalOption).not.toHaveBeenCalled()
    expect(f.rpc.discardStartupTask).not.toHaveBeenCalled()
    expect(f.rpc.releaseStartupTasks).not.toHaveBeenCalled()
  })

  it('propagates a stale release without retrying through global options', async () => {
    const f = fixture()
    f.rpc.getNativeCapabilities.mockResolvedValue({
      rpcExtensions: [
        'taiji.listStartupTasks',
        'taiji.releaseStartupTasks',
        'taiji.discardStartupTask',
      ],
    })
    f.rpc.listStartupTasks.mockResolvedValue({
      sessionId: 'a'.repeat(32),
      holdEnabled: true,
      tasks: [{ gid: first, resume: true }],
      nextAfter: null,
    })
    f.rpc.releaseStartupTasks.mockRejectedValue(new Error('session changed'))
    await expect(
      (await f.guard.prepare([])).reconcile(() => false)
    ).rejects.toThrow('session changed')
    expect(f.rpc.changeGlobalOption).not.toHaveBeenCalled()
  })
})

it('bounds concurrent NAS checks, preserves order and drops changed owners', async () => {
  const f = fixture()
  const tasks = Array.from(
    { length: 12 },
    (_, i) => [(i + 1).toString(16).padStart(16, '0'), true] as const
  )
  f.rpc.getGlobalOption.mockResolvedValue({
    'motrix-startup-tasks': JSON.stringify(tasks),
  })
  let active = 0,
    peak = 0
  let changed = false
  const initial = { completed: f.completed, held: f.held, owners: new Map() }
  const next = { ...initial, owners: new Map([[second, null]]) }
  const guard = new TaijiStartupGuard({
    rpc: f.rpc,
    removeResult: f.removeResult,
    createTaskReader: () => () => (changed ? next : initial),
    authorizeResume: async (gid) => {
      active++
      peak = Math.max(peak, active)
      await Promise.resolve()
      if (gid === first) changed = true
      active--
      return true
    },
  })
  await (await guard.prepare([])).reconcile(() => false)
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThanOrEqual(4)
  expect(f.rpc.changeGlobalOption).toHaveBeenCalledWith({
    'motrix-release-startup': JSON.stringify(
      tasks.map(([gid]) => gid).filter((gid) => gid !== second)
    ),
  })
})

it('does not release an in-flight authorization batch after shutdown', async () => {
  const f = fixture()
  let stopping = false
  f.authorizeResume.mockImplementation(async () => {
    stopping = true
    return true
  })
  await (await f.guard.prepare([])).reconcile(() => stopping)
  expect(f.rpc.changeGlobalOption).not.toHaveBeenCalled()
})
