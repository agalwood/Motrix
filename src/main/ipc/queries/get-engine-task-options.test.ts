import type { EngineAdapter } from '@core/engine/engine-adapter'
import { createGetEngineTaskOptionsHandler } from '@core/engine/get-engine-task-options'
import { describe, expect, it, vi } from 'vitest'

describe('getEngineTaskOptions handler', () => {
  it('delegates to adapter.getEngineTaskOptions', async () => {
    const engine = {
      getEngineTaskOptions: vi.fn().mockResolvedValue({
        headers: [{ name: 'User-Agent', value: 'Foo' }],
      }),
    } as unknown as Pick<EngineAdapter, 'getEngineTaskOptions'>
    const handler = createGetEngineTaskOptionsHandler({ engine })
    const result = await handler('gid-1')
    expect(engine.getEngineTaskOptions).toHaveBeenCalledWith('gid-1')
    expect(result).toEqual({
      headers: [{ name: 'User-Agent', value: 'Foo' }],
    })
  })

  it('returns null when adapter returns null', async () => {
    const engine = {
      getEngineTaskOptions: vi.fn().mockResolvedValue(null),
    } as unknown as Pick<EngineAdapter, 'getEngineTaskOptions'>
    const handler = createGetEngineTaskOptionsHandler({ engine })
    expect(await handler('gid-1')).toBeNull()
  })
})
