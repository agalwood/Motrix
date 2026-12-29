import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, link, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { mediaQuickJsPaths, openQuickJsSession } from './quickjs-session'
import { spawnResolve } from './ytdlp-execution'
import type { SpawnLike } from './ytdlp-locator'

const worker = path.resolve('dist-test/media-quickjs.cjs')
const local = mediaQuickJsPaths(worker, process.cwd(), true)
const binary = path.basename(local.executable)
const native = process.env.MOTRIX_FINALIZE_FS_TEST_BIN
const debug = path.resolve('packages/finalize-fs/target/debug', binary)
const executable = native
  ? path.resolve(path.dirname(native), binary)
  : existsSync(debug)
    ? debug
    : local.executable
const paths = { worker, executable }
const input = 'https://youtu.be/SampleClip1\n'
const run = promisify(execFile)

it('uses fixed application paths for the packaged and development relays', () => {
  const root = path.resolve('test-runtime')
  expect(mediaQuickJsPaths(worker, root, false).executable).toBe(
    path.join(root, 'bin', binary)
  )
  expect(local.executable).toBe(
    path.resolve(
      'packages/finalize-fs/dist',
      `${process.platform}-${process.arch}`,
      binary
    )
  )
})

async function sessionFixture(signal = AbortSignal.timeout(15000)) {
  const session = await openQuickJsSession(paths, signal)
  const dir = session.env.MOTRIX_QJS_DIR
  const file = path.join(dir, 'script.js')
  const command = (script = file, env = session.env) =>
    run(executable, ['--script', script], {
      env,
      maxBuffer: 17 * 1024 * 1024,
      timeout: 10000,
    })
  const write = (source: string) => writeFile(file, source, { mode: 0o600 })
  return { session, dir, file, command, write }
}

// Native CI always builds this pair. A renderer-only checkout may lack Rust.
describe.runIf(!!native || existsSync(executable))(
  'yt-dlp with bundled QuickJS',
  () => {
    it('runs pending jobs in fresh isolated contexts and preserves large UTF-8 replies', async () => {
      const { session, dir, write, command } = await sessionFixture()
      try {
        expect(
          (await run(executable, ['--help'], { env: session.env })).stdout
        ).toMatch(/^QuickJS version \d{4}-\d{2}-\d{2}\n$/)
        await write(
          'globalThis.previous = 1; Promise.resolve("媒体").then(s=>console.log(s,typeof process,typeof require,typeof fetch,typeof std,typeof __motrix_plugin_api__))'
        )
        expect((await command()).stdout).toBe(
          '媒体 undefined undefined undefined undefined undefined\n'
        )
        await write('print(typeof previous);print("界".repeat(1450000))')
        expect((await command()).stdout).toBe(
          `undefined\n${'界'.repeat(1450000)}\n`
        )
        expect(session.failed).toBe(false)
      } finally {
        await session.close()
      }
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('denies other sessions, unauthenticated clients and filesystem aliases', async () => {
      const { session, dir, file, command, write } = await sessionFixture()
      try {
        await write('print("ok")')
        const other = await sessionFixture()
        try {
          await other.write('print("private")')
          await expect(command(other.file)).rejects.toThrow()
          await expect(
            command(file, {
              ...session.env,
              MOTRIX_QJS_TOKEN: other.session.env.MOTRIX_QJS_TOKEN,
            })
          ).rejects.toThrow()
          const alias = path.join(dir, 'alias.js')
          await link(other.file, alias)
          await expect(command(alias)).rejects.toThrow()
          if (process.platform !== 'win32') {
            const redirect = path.join(dir, 'symlink.js')
            await symlink(other.file, redirect)
            await expect(command(redirect)).rejects.toThrow()
          }
          expect((await command()).stdout).toBe('ok\n')
        } finally {
          await other.session.close()
        }
      } finally {
        await session.close()
      }
    })

    it('rejects oversized output without exposing guest errors or partial output', async () => {
      const { session, write, command } = await sessionFixture()
      try {
        await write(
          'print("PRIVATE");for(let i=0;i<17;i++)print("x".repeat(1024*1024))'
        )
        await expect(command()).rejects.toMatchObject({
          stdout: '',
          stderr: 'Motrix QuickJS request failed\n',
        })
        await vi.waitFor(() => expect(session.failed).toBe(true))
      } finally {
        await session.close()
      }
    })

    it('terminates a busy worker on cancellation and removes its private directory', async () => {
      const controller = new AbortController()
      const { session, dir, write, command } = await sessionFixture(
        controller.signal
      )
      try {
        await write('while (true) {}')
        const pending = command()
        const timer = setTimeout(() => controller.abort(), 200)
        try {
          await expect(pending).rejects.toThrow()
        } finally {
          clearTimeout(timer)
        }
      } finally {
        await session.close()
      }
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    }, 8000)

    it('selects only QuickJS and never replays a failed script with the default runtime', async () => {
      const launches: string[][] = []
      let dir: string | undefined
      const start: SpawnLike = (_, args, opts) => {
        launches.push([...args])
        dir = opts.env?.MOTRIX_QJS_DIR
        const js = `
        const fs = require('node:fs')
        const file = require('node:path').join(process.env.TEMP,'guest.js')
        fs.writeFileSync(file,'throw new Error("PRIVATE")',{mode:0o600})
        require('node:child_process').spawnSync(process.argv[1],['--script',file])
        process.stdin.resume()
      `
        return spawn(
          process.execPath,
          ['-e', js, executable],
          opts
        ) as ReturnType<SpawnLike>
      }
      await expect(
        spawnResolve('fixture', ['--skip-download'], 8000, start, {
          input,
          quickjs: paths,
        })
      ).rejects.toMatchObject({ reason: 'runtime-failed' })
      expect(launches).toEqual([
        [
          '--no-js-runtimes',
          '--js-runtimes',
          `quickjs:${executable}`,
          '--skip-download',
        ],
      ])
      expect(dir).toBeTruthy()
      expect(existsSync(dir as string)).toBe(false)
    })
  }
)
