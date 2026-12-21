import type { MagnetFileSelectionPayload } from '@shared/schemas/add-task'
import { describe, expect, it, vi } from 'vitest'
import { MagnetSelectionQueue } from './magnet-selection-queue'

function selection(taskId: string): MagnetFileSelectionPayload {
  return {
    taskId,
    magnetUri: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
    meta: { name: taskId, infoHash: 'a'.repeat(40), files: [], totalSize: 0 },
    torrentBase64: 'YQ==',
    saveDir: '/downloads',
  }
}

function fixture() {
  const pending = new Set(['A', 'B', 'C'])
  const deps = {
    canOpen: vi.fn(() => true),
    isPending: (id: string) => pending.has(id),
    read: vi.fn(
      async (id: string): Promise<MagnetFileSelectionPayload | undefined> =>
        selection(id)
    ),
    show: vi.fn<(payload: MagnetFileSelectionPayload) => void>(),
    onReadError: vi.fn(),
  }
  return { queue: new MagnetSelectionQueue(deps), deps, pending }
}

describe('desktop magnet selection', () => {
  it('presents each ID once in arrival order across confirmations and dismissals', async () => {
    const { queue, deps } = fixture()
    for (const id of ['A', 'B', 'A', 'C', 'B']) queue.offer(selection(id))
    expect(deps.show.mock.calls.map(([value]) => value.taskId)).toEqual(['A'])
    for (let i = 0; i < 3; i++) {
      queue.dismiss()
      await Promise.all([queue.openNext(), queue.openNext()])
    }
    expect(deps.show.mock.calls.map(([value]) => value.taskId)).toEqual([
      'A',
      'B',
      'C',
    ])
    expect(deps.read.mock.calls).toEqual([['B'], ['C']])
  })

  it('protects a new draft even if it opens during a metadata read', async () => {
    const { queue, deps } = fixture()
    deps.canOpen.mockReturnValue(false)
    queue.offer(selection('A'))
    expect(deps.show).not.toHaveBeenCalled()
    deps.canOpen.mockReturnValue(true)
    const opening = queue.openNext()
    deps.canOpen.mockReturnValue(false)
    await opening
    expect(deps.show).not.toHaveBeenCalled()
    deps.canOpen.mockReturnValue(true)
    await queue.openNext()
    expect(deps.show).toHaveBeenCalledExactlyOnceWith(selection('A'))
  })

  it('does not present an already-read task if another client confirmed it during IO', async () => {
    const { queue, deps, pending } = fixture()
    deps.canOpen.mockReturnValue(false)
    queue.offer(selection('A'))
    queue.offer(selection('B'))
    deps.canOpen.mockReturnValue(true)
    const opening = queue.openNext()
    pending.delete('A')
    await opening
    expect(deps.show).toHaveBeenCalledExactlyOnceWith(selection('B'))
  })

  it('skips tasks settled by the host and continues past missing metadata', async () => {
    const { queue, deps, pending } = fixture()
    deps.canOpen.mockReturnValue(false)
    for (const id of ['A', 'B', 'C']) queue.offer(selection(id))
    deps.canOpen.mockReturnValue(true)
    deps.read.mockRejectedValueOnce(new Error('missing torrent'))
    const opening = queue.openNext()
    pending.delete('B')
    await opening
    expect(deps.show).toHaveBeenCalledExactlyOnceWith(selection('C'))
    expect(deps.onReadError).toHaveBeenCalledOnce()
  })
})
