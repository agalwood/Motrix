import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { getLogger } from '@core/logger'
import { z } from 'zod'

const log = getLogger('libtorrent-session')

const fileSchema = z.object({
  index: z.number(),
  path: z.string(),
  size: z.number(),
  done: z.number(),
  selected: z.boolean(),
})

const peerSchema = z.object({
  ip: z.string(),
  port: z.number(),
  progress: z.number(),
  down_speed: z.number(),
  up_speed: z.number(),
})

export const libtorrentSnapshotSchema = z.object({
  gid: z.string(),
  state: z.enum(['active', 'paused', 'error']),
  name: z.string(),
  info_hash: z.string(),
  total: z.number(),
  verified: z.number(),
  uploaded: z.number(),
  down_rate: z.number(),
  up_rate: z.number(),
  peers: z.number(),
  seeds: z.number(),
  piece_length: z.number(),
  has_metadata: z.boolean(),
  metadata_only: z.boolean(),
  torrent_path: z.string(),
  save_path: z.string(),
  error: z.string(),
  seeding: z.boolean(),
  files: z.array(fileSchema),
  peer_rows: z.array(peerSchema),
})

export type LibtorrentSnapshot = z.infer<typeof libtorrentSnapshotSchema>

export interface LibtorrentAddMagnet {
  gid: string
  uri: string
  savePath: string
  metadataOnly: boolean
  pause?: boolean
  dlLimit?: number
  ulLimit?: number
}

export interface LibtorrentAddTorrent {
  gid: string
  metadata: Uint8Array
  savePath: string
  pause?: boolean
  dlLimit?: number
  ulLimit?: number
  selected?: number[]
  renamed?: Array<{ index: number; path: string }>
  privateTorrent?: boolean
}

export interface LibtorrentSession {
  addMagnet(input: LibtorrentAddMagnet): Promise<void>
  addTorrent(input: LibtorrentAddTorrent): Promise<void>
  pause(gid: string): Promise<void>
  resume(gid: string): Promise<void>
  remove(gid: string): Promise<void>
  list(): Promise<LibtorrentSnapshot[]>
  stop(): Promise<void>
}

const responseSchema = z.object({
  id: z.number().nullable().optional(),
  ok: z.boolean(),
  error: z.string().optional(),
  tasks: z.array(libtorrentSnapshotSchema).optional(),
})

function engineScript(): string | null {
  const resources =
    'resourcesPath' in process && typeof process.resourcesPath === 'string'
      ? process.resourcesPath
      : ''
  const candidates = [
    fileURLToPath(new URL('./libtorrent_engine.py', import.meta.url)),
    path.join(process.cwd(), 'src/core/torrent/libtorrent_engine.py'),
    resources ? path.join(resources, 'libtorrent_engine.py') : '',
  ].filter(Boolean)
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function pythonCandidates(): Array<{ command: string; args: string[] }> {
  const configured = process.env.MOTRIX_LIBTORRENT_PYTHON?.trim()
  const candidates: Array<{ command: string; args: string[] }> = []
  if (configured) candidates.push({ command: configured, args: [] })
  candidates.push({ command: 'py', args: ['-3.11'] })
  candidates.push({ command: 'python', args: [] })
  return candidates
}

function canImport(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const child = spawn(command, [...args, '-c', 'import libtorrent'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    const timer = setTimeout(() => {
      child.kill()
      finish(false)
    }, 8000)
    child.once('error', () => {
      clearTimeout(timer)
      finish(false)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      finish(code === 0)
    })
  })
}

export async function probeLibtorrentSession(): Promise<LibtorrentSession | null> {
  const script = engineScript()
  if (!script) {
    log.warn('libtorrent engine script is missing; BitTorrent stays on aria2')
    return null
  }
  for (const candidate of pythonCandidates()) {
    if (!(await canImport(candidate.command, candidate.args))) continue
    try {
      return new LibtorrentProcess(candidate.command, candidate.args, script)
    } catch (error) {
      log.warn({ err: error }, 'libtorrent process did not start')
    }
  }
  log.warn('libtorrent runtime is unavailable; BitTorrent stays on aria2')
  return null
}

class LibtorrentProcess implements LibtorrentSession {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<
    number,
    {
      resolve: (value: z.infer<typeof responseSchema>) => void
      reject: (error: Error) => void
    }
  >()
  private nextId = 1
  private queue: Promise<unknown> = Promise.resolve()
  private stopped = false

  constructor(command: string, args: readonly string[], script: string) {
    this.child = spawn(command, [...args, '-u', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', (line) => this.accept(line))
    this.child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text) log.warn({ stderr: text }, 'libtorrent engine stderr')
    })
    this.child.once('error', (error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)))
    })
    this.child.once('exit', (code) => {
      if (!this.stopped) {
        this.failAll(new Error(`libtorrent engine exited ${code ?? 'null'}`))
      }
    })
  }

  addMagnet(input: LibtorrentAddMagnet): Promise<void> {
    return this.call({
      cmd: 'add_magnet',
      gid: input.gid,
      uri: input.uri,
      save_path: input.savePath,
      metadata_only: input.metadataOnly,
      pause: input.pause === true,
      dl_limit: input.dlLimit ?? 0,
      ul_limit: input.ulLimit ?? 0,
    }).then(() => undefined)
  }

  addTorrent(input: LibtorrentAddTorrent): Promise<void> {
    return this.call({
      cmd: 'add_torrent',
      gid: input.gid,
      metadata_b64: Buffer.from(input.metadata).toString('base64'),
      save_path: input.savePath,
      pause: input.pause === true,
      dl_limit: input.dlLimit ?? 0,
      ul_limit: input.ulLimit ?? 0,
      selected: input.selected ?? [],
      renamed: input.renamed ?? [],
      private: input.privateTorrent === true,
    }).then(() => undefined)
  }

  pause(gid: string): Promise<void> {
    return this.call({ cmd: 'pause', gid }).then(() => undefined)
  }

  resume(gid: string): Promise<void> {
    return this.call({ cmd: 'resume', gid }).then(() => undefined)
  }

  remove(gid: string): Promise<void> {
    return this.call({ cmd: 'remove', gid }).then(() => undefined)
  }

  async list(): Promise<LibtorrentSnapshot[]> {
    const response = await this.call({ cmd: 'list' })
    return response.tasks ?? []
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    try {
      await this.call({ cmd: 'shutdown' })
    } catch {
      // The process may already be gone.
    }
    this.child.kill()
  }

  private call(
    body: Record<string, unknown>
  ): Promise<z.infer<typeof responseSchema>> {
    const run = this.queue.then(() => this.send(body))
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private send(
    body: Record<string, unknown>
  ): Promise<z.infer<typeof responseSchema>> {
    if (this.stopped || this.child.stdin.destroyed) {
      return Promise.reject(new Error('libtorrent engine is stopped'))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`libtorrent engine timed out on ${String(body.cmd)}`))
      }, 20000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.child.stdin.write(
        `${JSON.stringify({ ...body, id })}\n`,
        (error) => {
          if (!error) return
          clearTimeout(timer)
          this.pending.delete(id)
          reject(error)
        }
      )
    })
  }

  private accept(line: string): void {
    let parsed: z.infer<typeof responseSchema>
    try {
      parsed = responseSchema.parse(JSON.parse(line))
    } catch (error) {
      log.warn({ err: error }, 'libtorrent engine returned an unreadable line')
      return
    }
    const id = parsed.id
    if (id == null) return
    const waiter = this.pending.get(id)
    if (!waiter) return
    this.pending.delete(id)
    if (!parsed.ok) {
      waiter.reject(
        new Error(parsed.error || 'libtorrent engine request failed')
      )
      return
    }
    waiter.resolve(parsed)
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
  }
}
