import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DurableFinalizeRuntime } from '@core/session/durable-finalize-runtime'
import { SqliteFinalizeJournalRepository } from '@core/session/finalize-journal-repository'
import { migrate } from '@core/session/migrations'
import { makeDownloadTask } from '@test-utils/task'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  artifactContentEquals,
  artifactIdentityEquals,
  readRenameFileIdentity,
} from './artifact-identity'
import { ArtifactMutationLeaseCoordinator } from './artifact-mutation-lease'
import { NativeFinalizeFilesystemAdapter } from './filesystem-adapter'
import { FinalizeCommitter } from './finalize-committer'
import * as hashing from './hash-opened-file'
import { NativeFinalizeArtifactOperations } from './native-artifact-operations'

const binary = path.resolve(
  process.env.MOTRIX_FINALIZE_FS_TEST_BIN ??
    'packages/finalize-fs/target/debug/motrix-finalize-fs.exe'
)

describe.runIf(process.platform === 'win32' && existsSync(binary))(
  'NTFS file system tunneling',
  () => {
    const roots: string[] = []
    afterEach(async () => {
      vi.restoreAllMocks()
      await Promise.all(
        roots
          .splice(0)
          .map((root) => rm(root, { recursive: true, force: true }))
      )
    })
    async function setup() {
      const root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'motrix-ntfs-tunnel-'))
      )
      roots.push(root)
      const adapter = new NativeFinalizeFilesystemAdapter(binary)
      const operations = new NativeFinalizeArtifactOperations(adapter)
      await operations.assertSupported()
      return { root, adapter, operations }
    }
    async function prepareTunneledRename(
      source: string,
      target: string,
      payload: string
    ) {
      await writeFile(target, '')
      await writeFile(source, payload)
      // Distinct deterministic creation times prove this exercises NTFS's
      // tunnel cache, rather than merely renaming onto an unused name.
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$ErrorActionPreference='Stop'; [IO.File]::SetCreationTimeUtc($env:MOTRIX_TUNNEL_TARGET, [DateTime]::Parse('2020-01-01T00:00:00Z').ToUniversalTime()); [IO.File]::SetCreationTimeUtc($env:MOTRIX_TUNNEL_SOURCE, [DateTime]::Parse('2021-01-01T00:00:00Z').ToUniversalTime())",
        ],
        {
          env: {
            ...process.env,
            MOTRIX_TUNNEL_TARGET: target,
            MOTRIX_TUNNEL_SOURCE: source,
          },
          timeout: 15_000,
        }
      )
      const placeholder = await readRenameFileIdentity(target)
      const original = await readRenameFileIdentity(source)
      expect(original.birthtimeNs).not.toBe(placeholder.birthtimeNs)
      await rm(target)
      return { placeholder, original }
    }

    it.each([
      ['guarded', ''],
      ['guarded', 'complete payload'],
      ['legacy', ''],
      ['legacy', 'complete payload'],
      ['rollback', ''],
      ['rollback', 'complete payload'],
    ] as const)(
      'publishes an NTFS tunneled rename through %s (%s)',
      async (mode, payload) => {
        const { root, adapter, operations } = await setup()
        const target = path.join(root, 'tunneled.zip')
        const source = `${target}.motrix`
        const db = new Database(':memory:')
        migrate(db)
        try {
          const { original, placeholder } = await prepareTunneledRename(
            source,
            target,
            payload
          )
          const held =
            mode !== 'legacy'
              ? await operations.prepareFileRename(source, target)
              : null
          if (mode !== 'legacy') expect(held).not.toBeNull()
          try {
            const repository = new SqliteFinalizeJournalRepository(db, {
              commitTerminalBoundary: (record) => {
                if (mode === 'rollback')
                  throw new Error('terminal commit failed')
                db.prepare(
                  "UPDATE plugin_finalize_journals SET phase='db_committed', plan_json=json_set(plan_json, '$.phase', 'db_committed') WHERE plan_id=?"
                ).run(record.journalId)
              },
            })
            const committer = new FinalizeCommitter({
              fs: operations,
              repository,
              leases: new ArtifactMutationLeaseCoordinator([]),
              privatePathFor: () => '',
              rollbackPathFor: () => '',
              exactIdentity: artifactIdentityEquals,
              sameContent: artifactContentEquals,
            })
            const hash = vi.spyOn(hashing, 'hashOpenedFile')
            const publication = committer.commit(
              {
                planId: 'tunnel',
                taskId: 'task',
                saveDir: root,
                sourcePath: source,
                targetPath: target,
                sourceIdentity: held?.sourceIdentity ?? original,
                contributors: [],
                metadataOps: [],
              },
              undefined,
              held ?? undefined
            )
            if (mode === 'rollback') {
              await expect(publication).rejects.toThrow(
                'terminal commit failed'
              )
              const row = db
                .prepare(
                  'SELECT phase, plan_json FROM plugin_finalize_journals'
                )
                .get() as { phase: string; plan_json: string }
              const journal = JSON.parse(row.plan_json)
              expect(journal.targetIdentity.birthtimeNs).toBe(
                placeholder.birthtimeNs
              )
              expect(journal.restoredSourceIdentity).toEqual(
                await readRenameFileIdentity(source)
              )
              expect(row.phase).toBe('cleaned')
              expect(await readFile(source, 'utf8')).toBe(payload)
              expect(existsSync(target)).toBe(false)
              expect(hash).not.toHaveBeenCalled()
              return
            }
            const result = await publication
            expect(result.targetIdentity).toMatchObject({
              kind: 'rename-file',
              platformFileId: original.platformFileId,
              size: original.size,
              mtimeNs: original.mtimeNs,
              birthtimeNs: placeholder.birthtimeNs,
            })
            expect(hash).not.toHaveBeenCalled()
            expect(
              db.prepare('SELECT phase FROM plugin_finalize_journals').get()
            ).toEqual({ phase: 'cleaned' })
            expect(await readFile(target, 'utf8')).toBe(payload)
            expect(existsSync(source)).toBe(false)
          } finally {
            await held?.close()
          }
        } finally {
          db.close()
          await adapter.dispose()
        }
      },
      30_000
    )

    it.each([false, true])(
      'recovers a real tunneled target from an old SQLite quarantine (terminal failure: %s)',
      async (failTerminal) => {
        const { root, adapter, operations } = await setup()
        const target = path.join(root, 'old-tunnel.zip')
        const source = `${target}.motrix`
        const payload = 'complete payload'
        const db = new Database(':memory:')
        migrate(db)
        try {
          const { original, placeholder } = await prepareTunneledRename(
            source,
            target,
            payload
          )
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
              sourcePath: source,
              targetPath: target,
              sourceIdentity: original,
              contributors: [],
              metadataOps: [],
            },
          })
          const held = await operations.prepareFileRename(source, target)
          if (!held) throw new Error('missing synced rename guard')
          try {
            const installed = await held.publish()
            expect(installed.birthtimeNs).toBe(placeholder.birthtimeNs)
          } finally {
            await held.close()
          }
          // Recreate the old application's missing post-rename checkpoint.
          await repository.quarantine(
            'old',
            'renamed target has no matching durable stamp'
          )
          const terminal = vi.fn((mutation: { journalId: string }) => {
            db.prepare(
              "UPDATE plugin_finalize_journals SET phase='db_committed', plan_json=json_set(plan_json, '$.phase', 'db_committed') WHERE plan_id=?"
            ).run(mutation.journalId)
          })
          const runtime = new DurableFinalizeRuntime({
            db,
            fs: operations,
            session: {
              persistFinalizedArtifact: async (
                _task,
                _occurrence,
                _effects,
                commit
              ) => commit(terminal),
            },
          })
          const input = {
            task: makeDownloadTask({ id: 'task', saveDir: root }),
            occurrence: null,
            sourcePath: source,
            targetPath: target,
            contributors: [],
            metadataOps: [],
            postDeliveries: [],
          }
          await runtime.recoverAll()
          await expect(runtime.commit(input)).rejects.toThrow('SHA-256')
          const digest = createHash('sha256').update(payload).digest('hex')
          if (failTerminal) {
            terminal.mockImplementationOnce(() => {
              throw new Error('database unavailable')
            })
            await expect(
              runtime.commit({ ...input, recoverySha256: digest })
            ).rejects.toThrow('database unavailable')
            // The verified content checkpoint survives; startup can safely
            // restore the source before a normal retry publishes it again.
            await runtime.recoverAll()
            expect(await readFile(source, 'utf8')).toBe(payload)
            expect(existsSync(target)).toBe(false)
            await expect(runtime.commit(input)).resolves.toMatchObject({
              targetPath: target,
            })
            expect(terminal).toHaveBeenCalledTimes(2)
          } else {
            await expect(
              runtime.commit({ ...input, recoverySha256: digest })
            ).resolves.toMatchObject({
              targetIdentity: { kind: 'file', sha256: digest },
            })
            expect(terminal).toHaveBeenCalledOnce()
          }
          expect(await readFile(target, 'utf8')).toBe(payload)
          expect(existsSync(source)).toBe(false)
          expect(await runtime.hasPendingFinalization('task')).toBe(false)
        } finally {
          db.close()
          await adapter.dispose()
        }
      },
      30_000
    )
  }
)
