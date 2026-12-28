import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'

export interface QuickJsPaths {
  executable: string
  worker: string
}

/** Only fixed distribution paths are eligible. Never search the working
 * directory, plugin directories or PATH for the private IPC relay. */
export function mediaQuickJsPaths(
  worker: string,
  root: string,
  development?: boolean
): QuickJsPaths {
  const name = process.platform === 'win32' ? 'motrix-qjs.exe' : 'motrix-qjs'
  const packaged = path.join(root, 'bin', name)
  // A server can also start directly from a repository build without NODE_ENV.
  const local = path.join(
    root,
    'packages',
    'finalize-fs',
    'dist',
    `${process.platform}-${process.arch}`,
    name
  )
  const useLocal = development ?? (!existsSync(packaged) && existsSync(local))
  return {
    worker,
    executable: useLocal ? local : packaged,
  }
}

export async function openQuickJsSession(
  paths: QuickJsPaths,
  signal: AbortSignal
) {
  if (!path.isAbsolute(paths.worker) || !path.isAbsolute(paths.executable))
    throw new Error('Invalid media runtime path')
  await access(paths.executable, constants.X_OK)
  await access(paths.worker, constants.R_OK)
  signal.throwIfAborted()
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mq-'))
  const pipe = randomBytes(16).toString('hex')
  const token = randomBytes(32).toString('hex')
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\motrix-qjs-${pipe}`
      : path.join(directory, 'q.sock')
  const env = {
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
    MOTRIX_QJS_DIR: directory,
    MOTRIX_QJS_PIPE: pipe,
    MOTRIX_QJS_TOKEN: token,
  }
  let worker: Worker | undefined
  let watchdog: NodeJS.Timeout | undefined
  let failed = false
  function terminate() {
    clearTimeout(watchdog)
    void worker?.terminate()
  }
  async function close() {
    signal.removeEventListener('abort', terminate)
    clearTimeout(watchdog)
    try {
      await worker?.terminate()
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  try {
    // A truncated Unix socket address could otherwise escape the private directory.
    if (process.platform !== 'win32' && Buffer.byteLength(endpoint) > 103)
      throw new Error('Media socket path too long')
    signal.throwIfAborted()
    const child = new Worker(paths.worker, {
      workerData: { endpoint, token },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    })
    worker = child
    signal.addEventListener('abort', terminate, { once: true })
    await new Promise<void>((resolve, reject) => {
      const startup = setTimeout(
        () => reject(new Error('Media runtime timeout')),
        4000
      )
      const stop = () => {
        clearTimeout(startup)
        failed = true
        reject(new Error('Media runtime unavailable'))
      }
      child.on('error', stop)
      child.once('exit', stop)
      child.on('message', (status) => {
        if (status === 'ready') {
          clearTimeout(startup)
          resolve()
        } else if (status === 'running') {
          watchdog = setTimeout(() => {
            failed = true
            terminate()
          }, 18000)
        } else if (status === 'idle') clearTimeout(watchdog)
        else if (status === 'failed') failed = true
      })
    })
    // Exercise the actual packaged relay before yt-dlp can send any requests.
    const { stdout } = await promisify(execFile)(paths.executable, ['--help'], {
      signal,
      env,
      windowsHide: true,
      timeout: 2500,
      maxBuffer: 1024,
    })
    if (!/^QuickJS version \d{4}-\d{2}-\d{2}\s*$/.test(stdout) || failed)
      throw new Error('QuickJS probe failed')
    return {
      env,
      close,
      get failed() {
        return failed
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
