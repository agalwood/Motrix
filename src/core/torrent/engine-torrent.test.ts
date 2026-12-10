import { readFileSync } from 'node:fs'
import { BDictionary, type BInput, decode, encode } from '@motrix/torrent'
import { sha1 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { ErrorCode } from '@shared/errors'
import {
  parseEngineTorrent,
  torrentFileErrorKey,
  UnsupportedTorrentError,
} from '@shared/lib/engine-torrent'
import { describe, expect, it } from 'vitest'

const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(
      new URL(`./__fixtures__/libtorrent/${name}.torrent`, import.meta.url)
    )
  )
describe('current engine torrent capability projection', () => {
  it('selects v1 identity for hybrid and rejects v2 without truncating its SHA-256 hash', async () => {
    const parsed = await parseEngineTorrent(fixture('v2'))
    expect(parsed.identity.kind).toBe('hybrid')
    expect(parsed.infoHash).toHaveLength(40)
    await expect(parseEngineTorrent(fixture('v2-only'))).rejects.toMatchObject({
      code: ErrorCode.EngineFeatureUnavailable,
    })
    await expect(
      parseEngineTorrent(`magnet:?xt=urn:btmh:1220${'ab'.repeat(32)}`)
    ).rejects.toBeInstanceOf(UnsupportedTorrentError)
    expect(torrentFileErrorKey(new UnsupportedTorrentError('v2'))).toBe(
      'task.add.unsupportedTorrent'
    )
  })
  it('accepts hybrid metadata with advisory flags on only the v1 file view', async () => {
    const original = decode(fixture('v2')).value
    if (!(original instanceof BDictionary))
      throw new Error('Expected dictionary fixture')
    const readKey = (key: Uint8Array) => new TextDecoder().decode(key)
    const info = original.get('info')
    if (!(info instanceof BDictionary))
      throw new Error('Expected info dictionary')
    const modifiedInfo = new Map(
      info.entries.filter(([key]) => readKey(key) !== 'attr')
    )
    const infoWithHints = new Map<string | Uint8Array, BInput>(modifiedInfo)
    infoWithHints.set('attr', 'xhZ')
    const modified = new Map<string | Uint8Array, BInput>(
      original.entries.filter(([key]) => readKey(key) !== 'info')
    )
    modified.set('info', infoWithHints)
    const parsed = await parseEngineTorrent(encode(modified))
    expect(parsed.identity.kind).toBe('hybrid')
    expect(parsed.infoHash).toHaveLength(40)
    expect(parsed.files?.[0]?.length).toBe(65536)
  })

  it('uses aria2 utf-8 extensions while preserving boundaries and original metadata bytes', async () => {
    const bytes = encode({
      info: {
        name: new Uint8Array([255]),
        'name.utf-8': 'root',
        'piece length': 16384,
        pieces: new Uint8Array(),
        files: [
          { length: 0, path: [new Uint8Array([255])], 'path.utf-8': ['a/b'] },
        ],
      },
    })
    const original = bytes.slice()
    const parsed = await parseEngineTorrent(bytes)
    expect(parsed.files?.[0]?.pathComponents).toEqual(['root', 'a/b'])
    expect(bytes).toEqual(original)
  })
  it('rejects invalid UTF-8 and preserves a literal leading BOM in filenames', async () => {
    const info = {
      name: new Uint8Array([255]),
      length: 0,
      'piece length': 1,
      pieces: new Uint8Array(),
    }
    await expect(parseEngineTorrent(encode({ info }))).rejects.toThrow()
    expect(
      (
        await parseEngineTorrent(
          encode({ info: { ...info, name: '\uFEFFfile' } })
        )
      ).name
    ).toBe('\uFEFFfile')
  })
  it('rejects unsorted info that aria2 would rehash, but accepts unsorted outer metadata', async () => {
    const utf8 = new TextEncoder()
    const info = 'd4:name1:a6:lengthi0e12:piece lengthi16384e6:pieces0:e'
    await expect(
      parseEngineTorrent(utf8.encode(`d4:info${info}e`))
    ).rejects.toBeInstanceOf(UnsupportedTorrentError)
    const canonicalInfo =
      'd6:lengthi0e4:name1:a12:piece lengthi16384e6:pieces0:e'
    const parsed = await parseEngineTorrent(
      utf8.encode(`d4:info${canonicalInfo}7:comment4:notee`)
    )
    expect(parsed.name).toBe('a')
    expect(parsed.comment).toBe('note')
  })

  it('rejects metadata with file lengths beyond engine precision', async () => {
    const bytes = encode({
      info: {
        name: 'huge',
        length: 9007199254740993n,
        'piece length': 9007199254740991n,
        pieces: new Uint8Array(40),
      },
    })
    await expect(parseEngineTorrent(bytes)).rejects.toBeInstanceOf(
      UnsupportedTorrentError
    )
  })

  it('accepts hybrid magnet metadata without top-level piece layers and preserves exact hashes', async () => {
    const pieceLength = 65536
    const length = 131072
    const piecesRoot = new Uint8Array(32).fill(0x5a)
    const infoInput: BInput = {
      'file tree': {
        'win10.iso': {
          '': {
            length,
            'pieces root': piecesRoot,
          },
        },
      },
      length,
      'meta version': 2,
      name: 'win10.iso',
      'piece length': pieceLength,
      pieces: new Uint8Array(40).fill(0x3c),
    }
    const infoBytes = encode(infoInput)
    const magnetSaved = encode({
      announce: 'http://tracker.example/announce',
      info: infoInput,
    })
    const snapshot = magnetSaved.slice()

    const parsed = await parseEngineTorrent(magnetSaved)
    expect(parsed.identity).toEqual({
      kind: 'hybrid',
      sha1: bytesToHex(sha1(infoBytes)),
      sha256: bytesToHex(sha256(infoBytes)),
    })
    expect(parsed.infoHash).toBe(bytesToHex(sha1(infoBytes)))
    expect(parsed.name).toBe('win10.iso')
    expect(parsed.length).toBe(length)
    expect(parsed.pieceLength).toBe(pieceLength)
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files?.[0]).toMatchObject({
      name: 'win10.iso',
      path: 'win10.iso',
      length,
    })
    expect(magnetSaved).toEqual(snapshot)

    // Unsorted outer dictionary from ut_metadata save is accepted when info itself is canonical.
    const utf8 = new TextEncoder()
    const unsortedOuter = new Uint8Array([
      ...utf8.encode('d4:info'),
      ...infoBytes,
      ...utf8.encode('8:announce22:http://a.test/announcee'),
    ])
    const parsedUnsorted = await parseEngineTorrent(unsortedOuter)
    expect(parsedUnsorted.infoHash).toBe(parsed.infoHash)
    expect(parsedUnsorted.announce).toEqual(['http://a.test/announce'])

    // A complete .torrent file with an explicit but incomplete piece layers dict stays rejected.
    const brokenCompleteFile = encode({
      announce: 'http://tracker.example/announce',
      info: infoInput,
      'piece layers': {},
    })
    await expect(parseEngineTorrent(brokenCompleteFile)).rejects.toThrow(
      /piece layer/i
    )
  })

  it('still rejects v2-only magnet metadata without piece layers as unsupported', async () => {
    const decoded = decode(fixture('v2-only')).value
    if (!(decoded instanceof BDictionary)) {
      throw new Error('Expected dictionary fixture')
    }
    const readKey = (key: Uint8Array) => new TextDecoder().decode(key)
    const withoutLayers = new Map<Uint8Array, BInput>(
      decoded.entries.filter(([key]) => readKey(key) !== 'piece layers')
    )
    await expect(parseEngineTorrent(encode(withoutLayers))).rejects.toThrow(
      UnsupportedTorrentError
    )
  })
})
