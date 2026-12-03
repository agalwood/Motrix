import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  FileArtifactIdentity,
  RenameFileArtifactIdentity,
} from '@core/plugin/finalize/artifact-identity'
import type { FinalizeArtifactOperations } from '@core/plugin/finalize/finalize-committer'
import { RENAMED_TARGET_UNCHECKPOINTED } from '@core/plugin/finalize/finalize-recovery-errors'
import { makeDownloadTask } from '@test-utils/task'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DurableFinalizeRuntime } from './durable-finalize-runtime'
import { SqliteFinalizeJournalRepository } from './finalize-journal-repository'
import { migrate } from './migrations'

describe('verified recovery of an uncheckpointed rename target', () => {
  const databases: Database.Database[] = []
  afterEach(() => {
    for (const db of databases.splice(0)) db.close()
  })

  async function fixture() {
    const db = new Database(':memory:')
    databases.push(db)
    migrate(db)
    const root = path.resolve('downloads')
    const targetPath = path.join(root, 'archive.zip')
    const sourcePath = `${targetPath}.motrix`
    const original: RenameFileArtifactIdentity = {
      kind: 'rename-file',
      platformFileId: '123:456',
      size: 7,
      mtimeNs: '100',
      ctimeNs: '200',
      birthtimeNs: '50',
    }
    const stamp = { ...original, ctimeNs: '300', birthtimeNs: '40' }
    const content: FileArtifactIdentity = {
      kind: 'file',
      platformFileId: original.platformFileId,
      size: original.size,
      sha256: createHash('sha256').update('payload').digest('hex'),
    }
    const repository = new SqliteFinalizeJournalRepository(db, {
      commitTerminalBoundary: vi.fn(),
    })
    await repository.prepare({
      journalId: 'old',
      phase: 'prepared',
      publicationMode: 'move',
      plan: {
        planId: 'old',
        taskId: 'task',
        saveDir: root,
        sourcePath,
        targetPath,
        sourceIdentity: original,
        contributors: [],
        metadataOps: [],
      },
    })
    await repository.quarantine('old', RENAMED_TARGET_UNCHECKPOINTED)
    const state = { sourceExists: false, targetExists: true }
    const publish = vi.fn()
    const close = vi.fn()
    const fs = {
      prepareFileRename: vi.fn(async () => ({
        sourceIdentity: { ...stamp },
        publish,
        close,
      })),
      identity: vi.fn(async (name, expected) => {
        if (name === sourcePath) return state.sourceExists ? original : null
        if (name === targetPath && state.targetExists)
          return expected?.kind === 'rename-file'
            ? { ...stamp }
            : { ...content }
        return null
      }),
      sameFilesystem: vi.fn(),
      materializePrivate: vi.fn(),
      moveNoReplace: vi.fn(),
      makeDurable: vi.fn(),
      removeKnown: vi.fn(),
    } satisfies FinalizeArtifactOperations
    const terminal = vi.fn((mutation: { journalId: string }) => {
      db.prepare(
        "UPDATE plugin_finalize_journals SET phase='db_committed', plan_json=json_set(plan_json, '$.phase', 'db_committed') WHERE plan_id=?"
      ).run(mutation.journalId)
    })
    const beforeInstall = vi.fn()
    const runtime = new DurableFinalizeRuntime({
      db,
      fs,
      session: {
        persistFinalizedArtifact: async (
          _task,
          _occurrence,
          _effects,
          install
        ) => {
          beforeInstall()
          return install(terminal)
        },
      },
    })
    const input = {
      task: makeDownloadTask({ id: 'task', saveDir: root }),
      occurrence: null,
      sourcePath,
      targetPath,
      contributors: [],
      metadataOps: [],
      postDeliveries: [],
      recoverySha256: content.sha256,
    }
    const row = () =>
      db
        .prepare(
          'SELECT phase, plan_json, quarantine_reason FROM plugin_finalize_journals'
        )
        .get() as {
        phase: string
        plan_json: string
        quarantine_reason: string | null
      }
    return {
      db,
      runtime,
      repository,
      fs,
      input,
      state,
      stamp,
      content,
      terminal,
      beforeInstall,
      publish,
      close,
      row,
    }
  }

  it('leaves the target quarantined on startup and commits it only after explicit checksum verification', async () => {
    const s = await fixture()
    await s.runtime.recoverAll()
    expect(s.row().phase).toBe('quarantined')
    await expect(s.runtime.commit(s.input)).resolves.toMatchObject({
      journalId: 'old',
      targetIdentity: s.content,
    })
    expect(s.row().phase).toBe('cleaned')
    expect(s.row().quarantine_reason).toBeNull()
    expect(JSON.parse(s.row().plan_json).plan.sourceIdentity).toEqual(s.content)
    expect(s.terminal).toHaveBeenCalledOnce()
    expect(s.publish).not.toHaveBeenCalled()
    expect(s.fs.moveNoReplace).not.toHaveBeenCalled()
    expect(s.fs.removeKnown).not.toHaveBeenCalled()
    expect(s.close).toHaveBeenCalledOnce()
    expect(await s.runtime.hasPendingFinalization('task')).toBe(false)
  })

  it.each([
    'missing-digest',
    'wrong-digest',
    'both-names',
    'replacement',
    'size',
    'mtime',
    'missing-target',
    'no-guard',
    'plugin',
  ] as const)(
    'preserves the files and journal when verification is unsafe: %s',
    async (scenario) => {
      const s = await fixture()
      const input = {
        ...s.input,
        recoverySha256: s.input.recoverySha256 as string | undefined,
      }
      if (scenario === 'missing-digest') input.recoverySha256 = undefined
      if (scenario === 'wrong-digest') input.recoverySha256 = '0'.repeat(64)
      if (scenario === 'both-names') s.state.sourceExists = true
      if (scenario === 'replacement') s.stamp.platformFileId = '123:789'
      if (scenario === 'size') s.stamp.size++
      if (scenario === 'mtime') s.stamp.mtimeNs = '101'
      if (scenario === 'missing-target') s.state.targetExists = false
      if (scenario === 'no-guard')
        s.fs.prepareFileRename.mockResolvedValue(null as never)
      const before = s.row()
      await expect(
        s.runtime.commit({
          ...input,
          contributors: scenario === 'plugin' ? ['example.plugin'] : [],
        })
      ).rejects.toThrow()
      expect(s.row()).toEqual(before)
      expect(s.terminal).not.toHaveBeenCalled()
      expect(s.publish).not.toHaveBeenCalled()
      expect(s.fs.removeKnown).not.toHaveBeenCalled()
    }
  )

  it.each([
    'source-appears',
    'content-changes',
    'deleted-task',
    'journal-changes',
  ] as const)(
    'revalidates the target and journal inside the session persistence lane: %s',
    async (scenario) => {
      const s = await fixture()
      s.beforeInstall.mockImplementation(() => {
        if (scenario === 'source-appears') s.state.sourceExists = true
        if (scenario === 'content-changes') s.content.sha256 = '0'.repeat(64)
        if (scenario === 'deleted-task')
          s.db
            .prepare(
              "UPDATE plugin_finalize_journals SET quarantine_reason='task-deleted'"
            )
            .run()
        if (scenario === 'journal-changes')
          s.db
            .prepare(
              "UPDATE plugin_finalize_journals SET plan_json=json_set(plan_json, '$.plan.planId', 'different')"
            )
            .run()
      })
      await expect(s.runtime.commit(s.input)).rejects.toThrow()
      expect(s.row().phase).toBe('quarantined')
      expect(s.terminal).not.toHaveBeenCalled()
      expect(s.publish).not.toHaveBeenCalled()
      expect(s.close).toHaveBeenCalledOnce()
    }
  )

  it('keeps a content-verified recovery checkpoint if the terminal transaction fails', async () => {
    const s = await fixture()
    s.terminal.mockImplementation(() => {
      throw new Error('database unavailable')
    })
    await expect(s.runtime.commit(s.input)).rejects.toThrow(
      'database unavailable'
    )
    expect(s.row().phase).toBe('target_installed')
    expect(s.row().quarantine_reason).toBeNull()
    const [record] = await s.repository.listRecoverable()
    expect(record.plan.sourceIdentity).toEqual(s.content)
    expect(record.targetIdentity).toEqual(s.content)
    expect(s.publish).not.toHaveBeenCalled()
    expect(s.close).toHaveBeenCalledOnce()
  })

  it('does not demote a committed task when journal cleanup fails', async () => {
    const s = await fixture()
    s.db.exec(
      "CREATE TRIGGER fail_cleanup BEFORE UPDATE ON plugin_finalize_journals WHEN NEW.phase='cleaned' BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END"
    )
    await expect(s.runtime.commit(s.input)).resolves.toMatchObject({
      cleanupPending: true,
    })
    expect(s.row().phase).toBe('db_committed')
    expect(s.terminal).toHaveBeenCalledOnce()
    expect(s.close).toHaveBeenCalledOnce()
  })
})
