import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  unlink,
} from 'node:fs/promises'
import path from 'node:path'
import type { SegmentPlan } from './segment-plan'

const lifetime = 24 * 60 * 60 * 1000
const cacheDir = /^parts-(audio|video)-[a-f0-9]{64}$/
const cachedFile = /^(\d+)-([a-f0-9]{64})\.part$/

// The exact format key already binds the page and both selected tracks.
// Only reduce volatile signing fields for a known, bounded YouTube range or
// sequence. Retain the complete URL identity for all other providers.
function resourceIdentity(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.googlevideo.com'))
    return raw
  const params = new URLSearchParams(url.search)
  const components = url.pathname.split('/')
  if (components[1] !== 'videoplayback') return raw
  for (let i = 2; i + 1 < components.length; i += 2)
    params.set(components[i], components[i + 1])
  if (params.get('source') !== 'youtube' || !params.has('itag')) return raw
  if (params.has('range') && params.has('lmt') && params.has('clen'))
    return [
      'range',
      ...['itag', 'xtags', 'lmt', 'clen', 'dur', 'mime', 'range'].map((k) =>
        params.get(k)
      ),
    ]
  if (params.has('gosq') || params.has('sq'))
    return [
      'hls',
      ...[
        'id',
        'itag',
        'xtags',
        'lmt',
        'sq',
        'gosq',
        'begin',
        'len',
        'file',
        'is',
        'mime',
      ].map((k) => params.get(k)),
    ]
  return raw
}

async function digest(file: string) {
  const source = await open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0)
  )
  try {
    const stats = await source.stat()
    if (!stats.isFile() || !stats.size) throw new Error('Invalid media part')
    const hash = createHash('sha256')
    for await (const chunk of source.createReadStream({ autoClose: false }))
      hash.update(chunk)
    return { hash: hash.digest('hex'), size: stats.size }
  } finally {
    await source.close()
  }
}

export interface PartCache {
  restore(index: number, output: string): Promise<number | undefined>
  save(index: number, file: string): Promise<void>
}

/** Bound cached files to a single task and plan. Never persist stream URLs. */
export async function openPartCache(
  root: string,
  stream: 'audio' | 'video',
  format: string,
  plan: SegmentPlan
): Promise<PartCache | undefined> {
  const parts = plan.init ? [plan.init, ...plan.segments] : plan.segments
  if (!plan.isComplete || parts.length < 2 || parts.some((p) => p.key)) return
  const hash = createHash('sha256')
  hash.update(
    JSON.stringify([
      format,
      stream,
      plan.container,
      !!plan.init,
      parts.length,
      plan.timeline,
    ])
  )
  for (const p of parts)
    hash.update(
      JSON.stringify([resourceIdentity(p.url), p.byteRange, p.expectedBytes])
    )
  const dir = path.join(root, `parts-${stream}-${hash.digest('hex')}`)
  if (!(await lstat(root)).isDirectory()) return
  await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err
  })
  if (!(await lstat(dir)).isDirectory()) return
  const found = new Map<number, string>()
  for (const file of await readdir(dir)) {
    const match = cachedFile.exec(file)
    if (match) found.set(Number(match[1]), match[2])
  }
  return {
    async restore(index, output) {
      const expected = found.get(index)
      if (!expected) return
      const file = path.join(dir, `${index}-${expected}.part`)
      let copied = false
      try {
        if (
          !(await lstat(root)).isDirectory() ||
          !(await lstat(dir)).isDirectory()
        )
          return
        const info = await lstat(file)
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          Date.now() - info.mtimeMs > lifetime
        )
          throw new Error('Stale part')
        await copyFile(
          file,
          output,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
        )
        copied = true
        const actual = await digest(output)
        if (
          actual.hash !== expected ||
          (parts[index].expectedBytes &&
            parts[index].expectedBytes !== actual.size)
        )
          throw new Error('Invalid media part')
        return actual.size
      } catch {
        if (copied) await unlink(output).catch(() => {})
        found.delete(index)
        await unlink(file).catch(() => {})
        return
      }
    },
    async save(index, file) {
      try {
        if (
          !(await lstat(root)).isDirectory() ||
          !(await lstat(dir)).isDirectory()
        )
          return
        const info = await lstat(file)
        if (!info.isFile() || info.nlink !== 1) return
        const { hash } = await digest(file)
        const target = path.join(dir, `${index}-${hash}.part`)
        // Completed, unencrypted parts are read-only from here until cleanup.
        // Hard links avoid duplicating the download on the same volume.
        try {
          await link(file, target)
        } catch (err) {
          if (
            ['EXDEV', 'ENOTSUP', 'EPERM', 'EOPNOTSUPP'].includes(
              (err as NodeJS.ErrnoException).code ?? ''
            )
          )
            await copyFile(
              file,
              target,
              constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
            )
        }
      } catch {
        // A cache miss must never turn a successful transfer into a failure.
      }
    },
  }
}

export async function clearPartCache(root: string, expiredOnly = false) {
  if (!(await lstat(root)).isDirectory()) return
  for (const name of await readdir(root)) {
    if (!cacheDir.test(name)) continue
    const dir = path.join(root, name)
    const info = await lstat(dir)
    if (
      !info.isDirectory() ||
      (expiredOnly && Date.now() - info.mtimeMs < lifetime)
    )
      continue
    await rm(dir, { recursive: true, force: true })
  }
}
