// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  readStartupDuration,
  saveStartupDuration,
  startupTimeoutMs,
} from './startup-timeout'

it('bounds workload and historical estimates while preserving the cold-start minimum', () => {
  expect(startupTimeoutMs(0, 0)).toBe(30_000)
  expect(startupTimeoutMs(797, 100)).toBe(45_940)
  expect(startupTimeoutMs(797, 40_000)).toBe(120_000)
  expect(startupTimeoutMs(100_000, 10_000)).toBe(300_000)
  expect(startupTimeoutMs(0, 180_000)).toBe(300_000)
})

it('retains a slow sample across launches and replaces it after a fast boot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'motrix-startup-'))
  try {
    const file = path.join(dir, 'sample')
    expect(await readStartupDuration(file)).toBe(0)
    await writeFile(file, 'Infinity')
    expect(await readStartupDuration(file)).toBe(0)
    await saveStartupDuration(file, 0, 50_000)
    expect(await readStartupDuration(file)).toBe(50_000)
    await saveStartupDuration(file, 50_000, 250)
    expect(await readStartupDuration(file)).toBe(250)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
