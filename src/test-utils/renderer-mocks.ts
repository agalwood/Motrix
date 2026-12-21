import { vi } from 'vitest'

export interface CreateTransportMockOptions {
  platform?: NodeJS.Platform | 'web'
  connectionState?: 'connecting' | 'connected' | 'disconnected'
}

/**
 * 创建前端渲染层通用的 `@renderer/lib/transport` Mock 实例。
 * 零 Node/Core 依赖，可安全导入到所有 jsdom 渲染层单测。
 */
export function createTransportMock(options: CreateTransportMockOptions = {}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const invoke = vi.fn()
  const on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    let bucket = listeners.get(event)
    if (!bucket) {
      bucket = new Set()
      listeners.set(event, bucket)
    }
    bucket.add(listener)
  })
  const off = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    listeners.get(event)?.delete(listener)
  })
  const getConnectionState = vi.fn(() => options.connectionState ?? 'connected')
  const onConnectionChange = vi.fn(() => () => undefined)

  return {
    transport: {
      invoke,
      on,
      off,
      getConnectionState,
      onConnectionChange,
      platform: options.platform ?? ('darwin' as const),
    },
    invoke,
    on,
    off,
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args)
      }
    },
    reset() {
      invoke.mockReset()
      on.mockClear()
      off.mockClear()
      getConnectionState.mockClear()
      onConnectionChange.mockClear()
      listeners.clear()
    },
  }
}

/** 创建前端渲染层通用的 `@renderer/components/ui/toast` Mock 套件。 */
export function createToastMock() {
  const add = vi.fn(() => 'toast-1')
  const close = vi.fn()
  const update = vi.fn()
  const promise = vi.fn()
  return {
    toast: { add, close, update, promise },
    add,
    close,
    update,
    promise,
    reset() {
      add.mockReset()
      add.mockReturnValue('toast-1')
      close.mockReset()
      update.mockReset()
      promise.mockReset()
    },
  }
}
