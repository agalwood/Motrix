import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { FfmpegService } from './ffmpeg-service'

const binary = process.env.MOTRIX_FFMPEG_TEST_BIN

it.skipIf(!binary)(
  'remuxes PNG-prefixed MPEG-TS with video and audio instead of probing it as PNG',
  async () => {
    if (!binary) throw new Error('MOTRIX_FFMPEG_TEST_BIN is required')
    const directory = await mkdtemp(path.join(tmpdir(), 'motrix-mpegts-'))
    try {
      const source = path.join(directory, 'source.ts')
      execFileSync(binary, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x90:rate=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100',
        '-t',
        '2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-f',
        'mpegts',
        '-y',
        source,
      ])
      const prefix = Buffer.alloc(229)
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=',
        'base64'
      ).copy(prefix)
      const wrapped = path.join(directory, 'wrapped.ts')
      await writeFile(wrapped, Buffer.concat([prefix, await readFile(source)]))
      const output = path.join(directory, 'result.mp4')
      const service = new FfmpegService()
      const job = {
        binaryPath: binary,
        videoPath: wrapped,
        output,
        fromMpegts: true,
        durationSec: 2,
        format: 'mp4',
      }
      const oldArgs = service.buildArgs(job).slice(2)
      const old = spawnSync(binary, oldArgs, { encoding: 'utf8' })
      expect(old.status).not.toBe(0)
      await service.run(job, () => {})
      expect((await stat(output)).size).toBeGreaterThan(0)
      execFileSync(binary, [
        '-v',
        'error',
        '-xerror',
        '-i',
        output,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-f',
        'null',
        '-',
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  30_000
)
