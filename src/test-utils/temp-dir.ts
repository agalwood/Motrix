import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach } from 'vitest'

/**
 * 在单个异步测试作用域内创建临时目录，执行完毕后自动清理。
 */
export async function withTempDir<T>(
  prefix: string,
  operation: (dir: string) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    return await operation(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * 在当前 describe 块中注册 beforeEach/afterEach 临时目录生命周期，返回访问器。
 */
export function setupTempDir(prefix = 'motrix-test-'): {
  readonly path: string
} {
  let current = ''
  beforeEach(async () => {
    current = await mkdtemp(path.join(os.tmpdir(), prefix))
  })
  afterEach(async () => {
    if (current) {
      await rm(current, { recursive: true, force: true })
      current = ''
    }
  })
  return {
    get path() {
      return current
    },
  }
}

/**
 * 追踪单个测试文件内按需创建的多个临时目录，便于在 afterEach 中一键清理。
 */
export function createTempDirTracker(prefix = 'motrix-test-') {
  const dirs: string[] = []
  return {
    async create(customPrefix = prefix): Promise<string> {
      const dir = await mkdtemp(path.join(os.tmpdir(), customPrefix))
      dirs.push(dir)
      return dir
    },
    async createReal(customPrefix = prefix): Promise<string> {
      const dir = await realpath(
        await mkdtemp(path.join(os.tmpdir(), customPrefix))
      )
      dirs.push(dir)
      return dir
    },
    async cleanup(): Promise<void> {
      const targets = dirs.splice(0)
      await Promise.all(
        targets.map((dir) => rm(dir, { recursive: true, force: true }))
      )
    },
  }
}

/**
 * 与 `createTempDirTracker` 相同，并自动注册 `afterEach` 清理钩子。
 */
export function manageTempDirs(prefix = 'motrix-test-') {
  const tracker = createTempDirTracker(prefix)
  afterEach(() => tracker.cleanup())
  return tracker
}
