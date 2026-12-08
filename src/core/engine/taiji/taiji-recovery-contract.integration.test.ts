import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MotrixDatabase } from '@core/session/motrix-database'
import { TaskStatus } from '@shared/types/task'
import { bundled, listen, start } from '@test-utils/taiji'
import { expect, it } from 'vitest'

async function host(
  phase: string,
  directory: string,
  port: number,
  gid: string,
  url: string
) {
  const child = fork(
    path.resolve('src/test-utils/taiji-recovery-host.ts'),
    [phase, directory, String(port), gid, url],
    { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
  )
  let diagnostics = ''
  child.stderr?.on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-4000)
  })
  const exited = once(child, 'exit')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    const message = await Promise.race([
      once(child, 'message').then(([msg]) => msg),
      exited.then(() => {
        throw new Error(
          `recovery host exited before its barrier: ${diagnostics}`
        )
      }),
    ])
    if (phase !== 'replay') child.kill('SIGKILL')
    const [code, signal] = await exited
    expect(phase === 'replay' ? code : signal).toBe(
      phase === 'replay' ? 0 : 'SIGKILL'
    )
    return message
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
  }
}

it
  .skipIf(!process.env.MOTRIX_TAIJI_BIN && !existsSync(bundled))
  .each([false, true])(
  'recovers a published artifact and its outbox across host crashes (restart engine: %s)',
  async (restartEngine) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), 'motrix-recovery-contract-')
    )
    const body = Buffer.from('one durable artifact')
    let requests = 0
    const source = createServer((_req, res) => {
      requests++
      res.end(body)
    })
    let engine: Awaited<ReturnType<typeof start>> | undefined
    try {
      const url = `http://127.0.0.1:${await listen(source)}/source`
      engine = await start(directory)
      const gid = await engine.adapter.createDownload({
        uris: [url],
        saveDir: directory,
        filename: 'file.bin',
        deferFilePublication: true,
      })
      for (
        let n = 0;
        n < 200 && (await engine.adapter.getHttpOutput(gid)).state !== 'ready';
        n++
      )
        await delay(15)
      expect((await engine.adapter.getHttpOutput(gid)).state).toBe('ready')
      const transfers = requests
      expect(
        await host('publish', directory, engine.port, gid, url)
      ).toMatchObject({ name: 'published' })
      expect(
        await host('commit', directory, engine.port, gid, url)
      ).toMatchObject({ name: 'committed' })
      if (restartEngine) {
        const stopped = once(engine.child, 'exit')
        engine.child.kill('SIGKILL')
        await stopped
        await engine.close()
        engine = await start(directory)
      }
      const inspect = new MotrixDatabase(path.join(directory, 'motrix.db'))
      let occurrenceId: string | undefined
      try {
        inspect.init()
        const pending = inspect.listUndispatchedOccurrences()
        expect(pending).toHaveLength(1)
        occurrenceId = pending[0].occurrenceId
      } finally {
        inspect.close()
      }
      expect(
        await host('replay', directory, engine.port, gid, url)
      ).toMatchObject({
        name: 'replayed',
        observed: [occurrenceId],
        status: TaskStatus.Completed,
        files: [path.join(directory, 'file.bin')],
      })
      expect(
        await host('replay', directory, engine.port, gid, url)
      ).toMatchObject({ observed: [] })
      expect(
        (await readdir(directory)).filter((name) => name.startsWith('file'))
      ).toEqual(['file.bin'])
      expect(await readFile(path.join(directory, 'file.bin'))).toEqual(body)
      await expect(engine.adapter.getHttpOutput(gid)).rejects.toThrow(
        /not found/i
      )
      expect(requests).toBe(transfers)
    } finally {
      await engine?.close()
      source.closeAllConnections()
      await new Promise<void>((resolve) => source.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    }
  },
  65000
)
