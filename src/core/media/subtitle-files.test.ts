import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MotrixDatabase } from '@core/session/motrix-database'
import { taskPersistenceGraph } from '@core/session/session-manager'
import { makeDownloadTask } from '@test-utils/task'
import { expect, it } from 'vitest'
import { matchesSubtitleFile, publishSubtitleFile } from './subtitle-files'

it('owns only newly published subtitles and recognizes a later replacement', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'motrix-caption-'))
  const db = new MotrixDatabase(path.join(dir, 'motrix.db'))
  db.init()
  try {
    const task = makeDownloadTask({ saveDir: dir })
    db.saveTaskWithInstances(taskPersistenceGraph(task, Date.now(), null))
    const bytes = Buffer.from('WEBVTT\n'),
      src = path.join(dir, 'stage.vtt')
    const existing = path.join(dir, 'Film.fr.vtt'),
      owned = path.join(dir, 'Film.en.vtt')
    await writeFile(src, bytes)
    await writeFile(existing, bytes)
    for (const target of [existing, owned, owned])
      await publishSubtitleFile(db.database, task.id, src, target, bytes)
    const files = db.listSubtitleFiles(task.id)
    expect(files.map((f) => f.path)).toEqual([owned])
    expect(await matchesSubtitleFile(files[0])).toBe(true)
    await rm(owned)
    await writeFile(owned, 'edited')
    expect(await matchesSubtitleFile(files[0])).toBe(false)
    expect(await readFile(existing)).toEqual(bytes)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
