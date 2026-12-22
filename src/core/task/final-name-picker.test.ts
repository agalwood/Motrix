import { mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AppError } from '@shared/errors'
import { describe, expect, it, vi } from 'vitest'
import { FinalNamePickerImpl } from './final-name-picker'

function makeFs(existing: Set<string>) {
  return {
    exists: vi.fn(async (p: string) => existing.has(p)),
  }
}

describe('FinalNamePicker.pick', () => {
  it('treats dangling output entries as occupied without following them', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'motrix-picker-'))
    try {
      await symlink(
        path.join(dir, 'absent'),
        path.join(dir, 'payload'),
        'junction'
      )
      expect(await new FinalNamePickerImpl().pick(dir, 'payload')).toBe(
        'payload (1)'
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns original name when no collision', async () => {
    const picker = new FinalNamePickerImpl(makeFs(new Set()))
    expect(await picker.pick('/d', 'foo.mp4')).toBe('foo.mp4')
  })

  it('appends " (1)" on single collision', async () => {
    const picker = new FinalNamePickerImpl(makeFs(new Set(['/d/foo.mp4'])))
    expect(await picker.pick('/d', 'foo.mp4')).toBe('foo (1).mp4')
  })

  it('considers .motrix variants as collisions', async () => {
    const picker = new FinalNamePickerImpl(
      makeFs(new Set(['/d/foo.mp4.motrix']))
    )
    expect(await picker.pick('/d', 'foo.mp4')).toBe('foo (1).mp4')
  })

  it('ignores an unrelated adjacent aria2 file when choosing an HTTP output', async () => {
    const picker = new FinalNamePickerImpl(
      makeFs(new Set(['/d/f.bin.motrix.aria2']))
    )
    expect(await picker.pick('/d', 'f.bin')).toBe('f.bin')
  })

  it('reserves names owned by tasks whose payload is still staged elsewhere', async () => {
    const picker = new FinalNamePickerImpl(makeFs(new Set()))
    expect(await picker.pick('/d', 'foo.mp4', ['foo.mp4'])).toBe('foo (1).mp4')
  })

  it('increments through (1), (2), (3)', async () => {
    const picker = new FinalNamePickerImpl(
      makeFs(new Set(['/d/foo.mp4', '/d/foo (1).mp4', '/d/foo (2).mp4']))
    )
    expect(await picker.pick('/d', 'foo.mp4')).toBe('foo (3).mp4')
  })

  it('handles file without extension', async () => {
    const picker = new FinalNamePickerImpl(makeFs(new Set(['/d/README'])))
    expect(await picker.pick('/d', 'README')).toBe('README (1)')
  })

  it('handles dotfiles (.hidden)', async () => {
    const picker = new FinalNamePickerImpl(makeFs(new Set(['/d/.env'])))
    expect(await picker.pick('/d', '.env')).toBe('.env (1)')
  })

  it('handles multi-dot names (archive.tar.gz)', async () => {
    const picker = new FinalNamePickerImpl(
      makeFs(new Set(['/d/archive.tar.gz']))
    )
    expect(await picker.pick('/d', 'archive.tar.gz')).toBe('archive.tar (1).gz')
  })

  it('appends suffix at end when trailing dot-token has spaces/parens (BT folder)', async () => {
    // Real-world BT folder name reported by user. path.extname() would
    // return ".1 Tigole)" — spaces and parens are not a real extension,
    // so the suffix must go at the end of the whole name.
    const name =
      'The Godfather (1972) RM4K REPACK ' +
      '(1080p BluRay x265 HEVC 10bit AAC 5.1 Tigole)'
    const picker = new FinalNamePickerImpl(makeFs(new Set([`/d/${name}`])))
    expect(await picker.pick('/d', name)).toBe(`${name} (1)`)
  })

  it('appends suffix at end for version-like names (no real extension)', async () => {
    const picker = new FinalNamePickerImpl(
      makeFs(new Set(['/d/Project v1.2.3']))
    )
    expect(await picker.pick('/d', 'Project v1.2.3')).toBe('Project v1.2.3 (1)')
  })

  it('throws AppError when dedup exhausted at 9999', async () => {
    // Seed with 10000 collisions
    const collisions = new Set<string>(['/d/x.txt'])
    for (let i = 1; i <= 9999; i++) {
      collisions.add(`/d/x (${i}).txt`)
    }
    const picker = new FinalNamePickerImpl(makeFs(collisions))
    await expect(picker.pick('/d', 'x.txt')).rejects.toThrow(AppError)
  })
})

it.each(['darwin', 'win32'])(
  'reserves equivalent names on %s',
  async (platform) => {
    vi.stubGlobal('process', { ...process, platform })
    try {
      const picker = new FinalNamePickerImpl(makeFs(new Set()))
      expect(await picker.pick('/d', 'bundle', ['Bundle'])).toBe('bundle (1)')
      expect(await picker.pick('/d', 'Café', ['Cafe\u0301'])).toBe('Café (1)')
      expect(await picker.pick('/d', 'foo', ['FOO.ARIA2'])).toBe('foo')
      expect(await picker.pick('/d', 'foo.aria2', ['FOO.ARIA2'])).toBe(
        'foo (1).aria2'
      )
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it('reserves literal .aria2 filenames without inventing a second path', async () => {
  const picker = new FinalNamePickerImpl(makeFs(new Set(['/d/foo.aria2'])))
  expect(await picker.pick('/d', 'foo')).toBe('foo')
  expect(await picker.pick('/d', 'foo.aria2')).toBe('foo (1).aria2')
})
