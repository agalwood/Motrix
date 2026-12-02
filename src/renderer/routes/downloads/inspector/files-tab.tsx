import { FileList } from '@renderer/components/file-list/file-list'
import { Button } from '@renderer/components/ui/button'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { useTaskFiles } from '@renderer/hooks/use-task-files'
import { formatProgressPercent } from '@renderer/lib/format'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import type { DownloadTask, TaskFile } from '@shared/types/task'
import { TaskKind, TaskStatus, TaskType } from '@shared/types/task'
import {
  getDownloadProgress,
  isMagnetMetadataStage,
} from '@shared/utils/media-progress'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

const ACTIVE_DOWNLOAD = new Set<TaskStatus>([
  TaskStatus.Downloading,
  TaskStatus.Seeding,
  TaskStatus.FetchingMetadata,
])

const READ_ONLY_STATES = new Set<TaskStatus>([
  TaskStatus.Finalizing,
  TaskStatus.Completed,
  TaskStatus.Removed,
])

function arraysEqualSorted(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  const sa = [...a].sort((x, y) => x - y)
  const sb = [...b].sort((x, y) => x - y)
  return sa.every((v, i) => v === sb[i])
}

export function FilesTab({ task }: { task: DownloadTask }) {
  const { t } = useTranslation()
  const { formatBytes } = useByteFormat()
  const isMedia = task.kind === TaskKind.Hls || task.kind === TaskKind.Mux
  const isActive = ACTIVE_DOWNLOAD.has(task.status)
  const { files, loading } = useTaskFiles(
    task.id,
    isActive && task.status !== TaskStatus.Seeding,
    task.engineTaskId
  )
  const initial = task.bt?.selectedFiles ?? []
  const [draft, setDraft] = useState<number[]>(initial)
  // Direct HTTP/FTP and single-file tasks have no file selection to make.
  // Media tasks require the entire segment plan, so their list is read-only
  // too, with no select-all checkbox or Save/Cancel controls.
  const isStructurallyImmutable =
    isMedia ||
    task.type === TaskType.Http ||
    task.type === TaskType.Ftp ||
    files.length <= 1
  const isReadOnly =
    READ_ONLY_STATES.has(task.status) || isStructurallyImmutable
  const selectedIndices = isStructurallyImmutable
    ? files.map((file) => file.index)
    : isReadOnly
      ? initial
      : draft
  const dirty = !arraysEqualSorted(draft, initial)
  const canSave = dirty && draft.length > 0

  async function onSave() {
    await transport.invoke(Commands.SetSelectedFiles, {
      taskId: task.id,
      indices: draft,
    })
  }

  const totalSize = files.every((file) => file.size > 0)
    ? files.reduce((sum, file) => sum + file.size, 0)
    : null
  const unavailable = t('panel.downloads.inspector.activity.notAvailable')

  const metadataOnly =
    isMagnetMetadataStage(task) && task.status !== TaskStatus.MetadataReady

  if (metadataOnly || files.length === 0) {
    return (
      <p
        role="status"
        className="rounded-md border border-border p-3 text-xs text-muted-foreground"
      >
        {!metadataOnly && loading ? t('common.loading') : unavailable}
      </p>
    )
  }

  return (
    <div className="flex min-h-26 flex-1 flex-col gap-2 border border-border rounded-md">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <span>
          {t('panel.downloads.fileSummary', {
            total: files.length,
          })}
        </span>
        <span>
          {t('panel.downloads.inspector.overview.totalSize')}{' '}
          <bdi>{totalSize === null ? unavailable : formatBytes(totalSize)}</bdi>
        </span>
      </div>
      <FileList<TaskFile>
        scrollbar="custom"
        className="max-h-60"
        files={files}
        selectedIndices={selectedIndices}
        onSelectionChange={isReadOnly ? undefined : setDraft}
        readOnly={isReadOnly}
        renderRowSize={
          isMedia ? (f) => (f.size > 0 ? formatBytes(f.size) : '—') : undefined
        }
        rowTrailingLabel={t('panel.downloads.column.progress')}
        renderRowTrailing={
          isActive || isMedia
            ? (f) => {
                const progress =
                  f.progress ??
                  (files.length === 1 && !isMedia
                    ? getDownloadProgress(task)
                    : f.size > 0
                      ? f.completedBytes / f.size
                      : null)
                return (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {progress === null
                      ? unavailable
                      : `${formatProgressPercent(progress, 1).toFixed(1)}%`}
                  </span>
                )
              }
            : undefined
        }
        headerClassName="rounded-t-md"
        headerSlot={
          !isReadOnly && (
            <div className="flex shrink-0 justify-end gap-2">
              <Button
                variant="ghost"
                disabled={!dirty}
                onClick={() => setDraft(initial)}
                size="xs"
              >
                {t('common.cancel')}
              </Button>
              <Button disabled={!canSave} onClick={onSave} size="xs">
                {t('common.save')}
              </Button>
            </div>
          )
        }
      />
    </div>
  )
}
