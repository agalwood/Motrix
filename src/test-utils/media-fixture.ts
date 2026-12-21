import { createServer, type Server } from 'node:http'

/**
 * A two-rendition fMP4 HLS source for the media tests: one video track
 * and one audio track, each an init section plus moof/mdat segments.
 * The boxes are structurally valid (single-track init with mvex/trex,
 * default-base-is-moof fragments), so the engine's native synthesis
 * accepts the download; the sample payloads are deterministic filler.
 */

const SPS = Buffer.from([
  0x67, 0x42, 0xc0, 0x1e, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00, 0x00,
  0x03, 0x00, 0x40, 0x00, 0x00, 0x0c, 0xa3, 0xc5, 0x8b, 0xa8,
])
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80])

const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2)
  out.writeUInt16BE(value)
  return out
}
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value >>> 0)
  return out
}
const i32 = (value: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeInt32BE(value)
  return out
}
const u64 = (value: number | bigint): Buffer => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE(BigInt(value))
  return out
}
const zeros = (length: number) => Buffer.alloc(length)

/** One box: size + type + payload. */
const box = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload)
  return Buffer.concat([
    u32(body.length + 8),
    Buffer.from(type, 'latin1'),
    body,
  ])
}
const fullbox = (verflags: number, ...rest: Buffer[]): Buffer =>
  Buffer.concat([u32(verflags), ...rest])

const avcC = () =>
  box(
    'avcC',
    Buffer.from([0x01, 0x42, 0xc0, 0x1e, 0xff, 0xe1]),
    u16(SPS.length),
    SPS,
    Buffer.from([0x01]),
    u16(PPS.length),
    PPS
  )

const avc1Entry = (width: number, height: number) =>
  box(
    'avc1',
    zeros(6),
    u16(1),
    u16(0),
    zeros(12),
    u16(width),
    u16(height),
    u32(0x0048_0000),
    u32(0x0048_0000),
    zeros(4),
    u16(1),
    zeros(32),
    u16(0x0018),
    i32(-1),
    avcC()
  )

/** Minimal AAC-LC `esds` (44.1 kHz stereo, ASC 0x1210). */
const esds = () =>
  box(
    'esds',
    fullbox(0),
    Buffer.from([0x03, 0x19, 0x00, 0x00, 0x00]),
    Buffer.from([0x04, 0x11, 0x40, 0x15]),
    u32(5000),
    Buffer.from([0x05, 0x02, 0x12, 0x10]),
    Buffer.from([0x06, 0x01, 0x02])
  )

const mp4aEntry = (channels: number, rate: number) =>
  box(
    'mp4a',
    zeros(6),
    u16(1),
    zeros(8),
    u16(channels),
    u16(16),
    u16(0),
    u16(0),
    u32(rate << 16),
    esds()
  )

const UNITY_MATRIX = Buffer.concat([
  u32(0x0001_0000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x0001_0000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x4000_0000),
])

interface InitSpec {
  handler: 'vide' | 'soun'
  stsdEntry: Buffer
  timescale: number
  trackId: number
  widthHeight?: [number, number]
}

/** An init segment: ftyp + moov (one trak, mvex/trex). */
const buildInit = (spec: InitSpec): Buffer => {
  const mvhd = Buffer.concat([
    fullbox(0),
    u32(0),
    u32(0),
    u32(1000),
    u32(0),
    u32(0x0001_0000),
    u16(0x0100),
    u16(0),
    zeros(8),
    UNITY_MATRIX,
    zeros(24),
    u32(2),
  ])
  const [width, height] = spec.widthHeight ?? [0, 0]
  const tkhd = Buffer.concat([
    fullbox(0x0000_0003),
    u32(0),
    u32(0),
    u32(spec.trackId),
    u32(0),
    u32(0),
    zeros(8),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    UNITY_MATRIX,
    u32(width << 16),
    u32(height << 16),
  ])
  const mdhd = Buffer.concat([
    fullbox(0),
    u32(0),
    u32(0),
    u32(spec.timescale),
    u32(0),
    u16(0x55c4),
    u16(0),
  ])
  const hdlr = Buffer.concat([
    fullbox(0),
    u32(0),
    Buffer.from(spec.handler, 'latin1'),
    zeros(12),
  ])
  const mediaHeader =
    spec.handler === 'vide'
      ? box('vmhd', fullbox(1, zeros(8)))
      : box('smhd', fullbox(0, u16(0)), u16(0))
  const dref = Buffer.concat([fullbox(0), u32(1), box('url ', fullbox(1))])
  const stbl = Buffer.concat([
    box('stsd', fullbox(0), u32(1), spec.stsdEntry),
    box('stts', fullbox(0, u32(0))),
    box('stsc', fullbox(0), u32(0)),
    box('stsz', fullbox(0), u32(0), u32(0)),
    box('stco', fullbox(0, u32(0))),
  ])
  const moov = box(
    'moov',
    box('mvhd', mvhd),
    box(
      'trak',
      box('tkhd', tkhd),
      box(
        'mdia',
        box('mdhd', mdhd),
        box('hdlr', hdlr),
        box(
          'minf',
          mediaHeader,
          box('dinf', box('dref', dref)),
          box('stbl', stbl)
        )
      )
    ),
    box(
      'mvex',
      box('trex', fullbox(0), u32(spec.trackId), u32(1), u32(0), u32(0), u32(0))
    )
  )
  return Buffer.concat([
    box(
      'ftyp',
      Buffer.from('isom', 'latin1'),
      u32(1),
      Buffer.from('isom', 'latin1'),
      Buffer.from('mp41', 'latin1')
    ),
    moov,
  ])
}

interface Sample {
  duration: number
  size: number
  sync: boolean
  cts: number
}

/** One media segment (moof + mdat), default-base-is-moof anchored. */
const buildSegment = (
  trackId: number,
  seq: number,
  baseDecodeTime: number,
  samples: readonly Sample[],
  payload: Buffer
): Buffer => {
  const tfhd = Buffer.concat([fullbox(0x0002_0000), u32(trackId)])
  const tfdt = Buffer.concat([fullbox(0x0100_0000), u64(baseDecodeTime)])
  const trun = (dataOffset: number) =>
    Buffer.concat([
      fullbox(0x001 | 0x100 | 0x200 | 0x400 | 0x800),
      u32(samples.length),
      i32(dataOffset),
      ...samples.flatMap((sample) => [
        u32(sample.duration),
        u32(sample.size),
        u32(sample.sync ? 0x0200_0000 : 0x0101_0000),
        u32(sample.cts >>> 0),
      ]),
    ])
  const mfhd = box('mfhd', fullbox(0, u32(seq)))
  const boxes =
    box('tfhd', tfhd).length +
    box('tfdt', tfdt).length +
    box('trun', trun(0)).length
  // Samples start after the mdat header that follows the moof.
  const moofLength = 8 + mfhd.length + 8 + boxes
  const moof = box(
    'moof',
    mfhd,
    box(
      'traf',
      box('tfhd', tfhd),
      box('tfdt', tfdt),
      box('trun', trun(moofLength + 8))
    )
  )
  if (moof.length !== moofLength)
    throw new Error('media fixture: moof length prediction')
  return Buffer.concat([moof, box('mdat', payload)])
}

/** Deterministic fake sample payload. */
const sampleBytes = (seed: number, length: number): Buffer =>
  Buffer.from(
    Array.from({ length }, (_, i) => (((seed + i) & 0xff) * 3) & 0xff)
  )

/** A structurally valid AVCC H.264 sample (4-byte NAL length + one unit). */
const avccSample = (keyframe: boolean, size: number): Buffer => {
  const nalLength = Math.max(size - 4, 8)
  return Buffer.concat([
    u32(nalLength),
    Buffer.from([keyframe ? 0x65 : 0x41]),
    Buffer.from(
      Array.from({ length: nalLength - 1 }, (_, i) => 0x40 | (i % 32))
    ),
  ])
}

export const MEDIA_VIDEO_SEGMENTS = 8
export const MEDIA_AUDIO_SEGMENTS = 4

/** The source's files (for byte-level checks against what the engine stored). */
export const mediaFixture = () => ({
  videoInit: buildInit({
    handler: 'vide',
    stsdEntry: avc1Entry(320, 240),
    timescale: 1000,
    trackId: 1,
    widthHeight: [320, 240],
  }),
  audioInit: buildInit({
    handler: 'soun',
    stsdEntry: mp4aEntry(2, 44_100),
    timescale: 44_100,
    trackId: 1,
  }),
  video: videoSegments(),
  audio: audioSegments(),
})

const videoSegments = (): Buffer[] => {
  const samples: Sample[] = [0, 1, 2].map((i) => ({
    duration: 33,
    size: 512,
    sync: i === 0,
    cts: 0,
  }))
  return Array.from({ length: MEDIA_VIDEO_SEGMENTS }, (_, seq) =>
    buildSegment(
      1,
      seq,
      seq * 99,
      samples,
      Buffer.concat(
        samples.map((sample, i) => avccSample(i === 0, sample.size))
      )
    )
  )
}

const audioSegments = (): Buffer[] => {
  const samples: Sample[] = [0, 1, 2, 3].map(() => ({
    duration: 1024,
    size: 320,
    sync: true,
    cts: 0,
  }))
  return Array.from({ length: MEDIA_AUDIO_SEGMENTS }, (_, seq) =>
    buildSegment(
      1,
      seq,
      seq * 4096,
      samples,
      Buffer.concat(
        samples.map((sample, i) => sampleBytes(40 + seq + i, sample.size))
      )
    )
  )
}

/** The identity a gated source insists on before it serves a request. */
export interface MediaIdentity {
  referer: string
  userAgent: string
  /** The value of the `X-Token` header. */
  token: string
}

/** One request as the source saw it. */
export interface MediaRequest {
  /** The request's role in the task. */
  kind: 'master' | 'playlist' | 'init' | 'segment'
  path: string
  /** The request carried the identity (always true on an open source). */
  identity: boolean
}

export interface MediaOrigin {
  /** `<origin>/master.m3u8` is the task's URL. */
  url: (path: string) => string
  /** Serve video segments with an index below `count`; the rest wait. */
  release: (count: number) => void
  /** The requests the source has seen, in arrival order. */
  seen: () => MediaRequest[]
  close: () => Promise<void>
}

/**
 * Start the source on loopback. Every audio segment is served at once;
 * video segment `i` is held back until the released count passes it.
 * With an `identity`, a request that does not carry all of it is
 * answered 403.
 */
export async function startMediaOrigin(
  listen: (server: Server) => Promise<number>,
  identity?: MediaIdentity
): Promise<MediaOrigin> {
  const { videoInit, audioInit, video, audio } = mediaFixture()
  let released = 0
  const waiting = new Set<() => void>()
  const log: MediaRequest[] = []
  const playlist = (lines: string[]) => `${lines.join('\n')}\n`
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    const carries =
      request.headers.referer === identity?.referer &&
      request.headers['user-agent'] === identity?.userAgent &&
      request.headers['x-token'] === identity?.token
    log.push({
      kind: path.endsWith('.m3u8')
        ? path === '/master.m3u8'
          ? 'master'
          : 'playlist'
        : path.endsWith('.mp4')
          ? 'init'
          : 'segment',
      path,
      identity: identity === undefined || carries,
    })
    if (identity !== undefined && !carries) {
      response.writeHead(403)
      return response.end()
    }
    const base = `http://${request.headers.host}`
    const text = (body: string) => {
      response.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
      })
      response.end(body)
    }
    const binary = (body: Buffer) => {
      response.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': body.length,
      })
      response.end(body)
    }
    if (path === '/master.m3u8')
      return text(
        playlist([
          '#EXTM3U',
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="EN",DEFAULT=YES,URI="${base}/audio.m3u8"`,
          '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x240,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"',
          `${base}/video.m3u8`,
        ])
      )
    if (path === '/video.m3u8')
      return text(
        playlist([
          '#EXTM3U',
          '#EXT-X-VERSION:7',
          '#EXT-X-TARGETDURATION:1',
          `#EXT-X-MAP:URI="${base}/vinit.mp4"`,
          ...video.map((_, i) => `#EXTINF:0.099,\n${base}/vseg${i}.m4s`),
          '#EXT-X-ENDLIST',
        ])
      )
    if (path === '/audio.m3u8')
      return text(
        playlist([
          '#EXTM3U',
          '#EXT-X-VERSION:7',
          '#EXT-X-TARGETDURATION:1',
          `#EXT-X-MAP:URI="${base}/ainit.mp4"`,
          ...audio.map((_, i) => `#EXTINF:0.0928,\n${base}/aseg${i}.m4s`),
          '#EXT-X-ENDLIST',
        ])
      )
    if (path === '/vinit.mp4') return binary(videoInit)
    if (path === '/ainit.mp4') return binary(audioInit)
    const segment = /^\/([va])seg(\d+)\.m4s$/.exec(path)
    if (!segment) {
      response.writeHead(404)
      return response.end()
    }
    const index = Number(segment[2])
    const body = (segment[1] === 'v' ? video : audio)[index]
    if (!body) {
      response.writeHead(404)
      return response.end()
    }
    if (segment[1] === 'v' && index >= released) {
      const serve = () => {
        // A later release wakes every waiter; the ones still past
        // the released count go on waiting.
        if (index >= released) return
        waiting.delete(serve)
        if (!response.destroyed) binary(body)
      }
      waiting.add(serve)
      return
    }
    binary(body)
  })
  const port = await listen(server)
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    release: (count) => {
      released = count
      for (const serve of [...waiting]) serve()
    },
    seen: () => [...log],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
