// Independent of the plugin worker: no plugin bootstrap, globals or capabilities.
import { timingSafeEqual } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { parentPort, workerData } from 'node:worker_threads'
import variant from '@jitl/quickjs-wasmfile-release-sync'
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core'

const MAX_BYTES = 16 * 1024 * 1024
const HEADER = 64 + 4
const port = parentPort
if (!port) throw new Error('A media worker requires a parent')
const { endpoint, token } = workerData as { endpoint: string; token: string }
const secret = Buffer.from(token, 'ascii')

function evaluate(engine: QuickJSWASMModule, bytes: Buffer): Buffer {
  const ctx = engine.newContext()
  const deadline = performance.now() + 15_000
  const chunks: string[] = []
  let size = 0
  let exceeded = false
  try {
    ctx.runtime.setMemoryLimit(128 * 1024 * 1024)
    ctx.runtime.setMaxStackSize(1024 * 1024)
    ctx.runtime.setInterruptHandler(
      () => exceeded || performance.now() > deadline
    )
    const emit = ctx.newFunction('print', (value) => {
      if (exceeded || !value || ctx.typeof(value) !== 'string') return
      const line = ctx.getString(value)
      size += Buffer.byteLength(line) + 1
      if (size > MAX_BYTES || chunks.length >= 65_536) {
        exceeded = true
        return
      }
      chunks.push(line)
    })
    ctx.setProp(ctx.global, 'print', emit)
    emit.dispose()
    function run(source: string) {
      const result = ctx.evalCode(source, 'media.js', { type: 'global' })
      if (result.error) {
        result.error.dispose()
        throw new Error('Media script failed')
      }
      result.value.dispose()
    }
    // String conversion and joining are performed in the guest.
    run(`((emit) => {
      const log = (...args) => emit(args.map(String).join(' '))
      globalThis.print = log
      globalThis.console = { log }
    })(globalThis.print)`)
    if (bytes.includes(0)) throw new Error('Invalid media script')
    run(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    while (ctx.runtime.hasPendingJob()) {
      if (exceeded || performance.now() > deadline)
        throw new Error('Media script limit')
      const jobs = ctx.runtime.executePendingJobs(32)
      if (jobs.error) {
        jobs.error.dispose()
        throw new Error('Media job failed')
      }
    }
    if (exceeded || performance.now() > deadline)
      throw new Error('Media script limit')
    return Buffer.from(chunks.length ? `${chunks.join('\n')}\n` : '')
  } finally {
    ctx.dispose()
  }
}

async function serve() {
  const engine = await newQuickJSWASMModuleFromVariant(variant)
  const probe = engine.newContext()
  const version = /-- (\d{4}-\d{2}-\d{2}) version/.exec(
    probe.runtime.dumpMemoryUsage()
  )?.[1]
  probe.dispose()
  if (!version) throw new Error('Unknown QuickJS version')
  const help = Buffer.from(`QuickJS version ${version}\n`)
  let remaining = 12
  const server = createServer((socket: Socket) => {
    // Fixed token + big-endian size, then UTF-8 source. Zero means --help.
    const header = Buffer.alloc(HEADER)
    let received = 0
    let body: Buffer | undefined
    socket.on('error', () => socket.destroy())
    socket.setTimeout(8000, () => socket.destroy())
    socket.on('data', (chunk: Buffer) => {
      let offset = 0
      if (!body) {
        offset = chunk.copy(
          header,
          received,
          0,
          Math.min(chunk.length, HEADER - received)
        )
        received += offset
        if (received < HEADER) return
        const size = header.readUInt32BE(64)
        if (
          !timingSafeEqual(header.subarray(0, 64), secret) ||
          size > MAX_BYTES ||
          remaining-- <= 0
        ) {
          socket.destroy()
          return
        }
        body = Buffer.allocUnsafe(size)
        received = 0
      }
      if (chunk.length - offset > body.length - received) {
        socket.destroy()
        return
      }
      received += chunk.copy(body, received, offset)
      if (received !== body.length) return
      socket.pause()
      socket.setTimeout(24000)
      try {
        if (body.length) port?.postMessage('running')
        const output = body.length ? evaluate(engine, body) : help
        const length = Buffer.alloc(4)
        length.writeUInt32BE(output.length)
        socket.write(length)
        socket.end(output)
      } catch {
        // Script contents, errors and output never go to application logs.
        socket.destroy()
        port?.postMessage('failed')
      } finally {
        port?.postMessage('idle')
      }
    })
  })
  server.maxConnections = 2
  server.listen(endpoint, () => port?.postMessage('ready'))
}
void serve()
