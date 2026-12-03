import { CopyButton } from '@renderer/components/desktop-kit/copy-button'
import { ResetIcon, StatusErrorIcon } from '@renderer/components/icons'
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { toast } from '@renderer/components/ui/toast'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import type { TaskInspectorActivitySnapshotCache } from '@renderer/hooks/use-task-inspector-activity'
import { resolveFailureReason } from '@renderer/lib/failure-reason'
import { formatDurationHMS, formatProgressPercent } from '@renderer/lib/format'
import { readTorrentFile } from '@renderer/lib/parse-torrent-file'
import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import type { DownloadTask } from '@shared/types/task'
import { TaskInstancePhase, TaskStatus, TaskType } from '@shared/types/task'
import { canOfferRetry } from '@shared/types/task-actions'
import {
  getDownloadProgress,
  getOutputSize,
  getTransferMetrics,
  isMagnetMetadataStage,
  isMediaTask,
  mediaProgressPercent,
} from '@shared/utils/media-progress'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { StatusPill } from '../status-pill'
import {
  getTaskConnections,
  getTaskEta,
  getTaskSpeed,
} from '../task-column-values'
import { TaskTimestamp } from '../task-timestamp'
import { SeedingDuration } from './seeding-duration'
import { useTaskActions } from './use-task-actions'

function Card({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-md bg-muted/60 p-3">
      <h4 className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h4>
      <div className="flex flex-col gap-1 text-xs text-foreground">
        {children}
      </div>
    </div>
  )
}

function Row({
  label,
  value,
}: {
  label: string
  value: string | number | React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
      <span className="text-muted-foreground">{label}</span>
      {typeof value === 'string' || typeof value === 'number' ? (
        <bdi className="tabular-nums">{value}</bdi>
      ) : (
        value
      )}
    </div>
  )
}

function ErrorPanel({ task }: { task: DownloadTask }) {
  const { t, i18n } = useTranslation()
  const { onRetry } = useTaskActions([task])
  const [sha256, setSha256] = useState('')
  const [verifying, setVerifying] = useState(false)
  const needsDigest = task.errorDetailKey === 'task.error.detail.sourceHash'
  const failure = resolveFailureReason(
    {
      errorCode: task.errorCode,
      errorMessage: task.errorMessage,
      errorDetailKey: task.errorDetailKey,
      errorDetailParams: task.errorDetailParams,
    },
    { t, exists: (key) => i18n.exists(key) }
  )
  const metadataStage = isMagnetMetadataStage(task)
  const metadataRecoveryFailed =
    metadataStage &&
    task.errorDetailKey === 'task.recovery.startup.torrentMetaMissing'
  const reason = metadataRecoveryFailed
    ? t('panel.downloads.inspector.btDiagnostics.metadataRecoveryFailed')
    : metadataStage && task.errorCode === 'DL_TIMEOUT'
      ? t('panel.downloads.inspector.btDiagnostics.metadataTimeout')
      : failure.reason
  const hint =
    failure.hint ??
    (metadataStage
      ? t('panel.downloads.inspector.btDiagnostics.metadataRecoveryHint')
      : null)
  const showRetry = canOfferRetry(task)

  return (
    <div className="flex flex-col gap-2">
      <Alert variant="destructive" className="items-start">
        <StatusErrorIcon />
        <AlertTitle>{reason}</AlertTitle>
        {(hint || failure.technicalDetail) && (
          <AlertDescription className="min-w-0">
            {hint && <span className="block">{hint}</span>}
            {failure.technicalDetail && (
              <pre className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                {failure.technicalDetail}
              </pre>
            )}
          </AlertDescription>
        )}
        {needsDigest && showRetry && (
          <form
            className="col-start-2 flex items-center gap-2"
            onSubmit={async (event) => {
              event.preventDefault()
              if (verifying || !/^[0-9a-f]{64}$/i.test(sha256.trim())) return
              setVerifying(true)
              try {
                await onRetry({ alt: false, sha256: sha256.trim() })
              } finally {
                setVerifying(false)
              }
            }}
          >
            <Input
              aria-label={t('task.error.detail.sourceHash')}
              placeholder="SHA-256"
              value={sha256}
              onChange={(event) => setSha256(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              size="xs"
              type="submit"
              disabled={verifying || !/^[0-9a-f]{64}$/i.test(sha256.trim())}
            >
              {t('panel.downloads.action.retry')}
            </Button>
          </form>
        )}
        {showRetry && !needsDigest && (
          <AlertAction>
            <Button
              size="xs"
              variant="default"
              className="self-start"
              onClick={() => void onRetry()}
            >
              <ResetIcon data-icon="inline-start" />
              {t('panel.downloads.action.retry')}
            </Button>
          </AlertAction>
        )}
      </Alert>
      {metadataStage && showRetry && <RecoverMagnetButton task={task} />}
    </div>
  )
}

function RecoverMagnetButton({ task }: { task: DownloadTask }) {
  const { t } = useTranslation()
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const key = 'panel.downloads.inspector.btDiagnostics'
  return (
    <div>
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={() => fileInput.current?.click()}
      >
        {t(`${key}.recoverWithTorrent`)}
      </Button>
      <input
        ref={fileInput}
        type="file"
        accept=".torrent"
        hidden
        aria-label={t(`${key}.recoverWithTorrent`)}
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (!file || busy) return
          setBusy(true)
          try {
            const torrent = await readTorrentFile(file)
            if (torrent.meta.infoHash !== task.infoHash?.toLowerCase()) {
              toast.add({
                title: t(`${key}.torrentHashMismatch`),
                type: 'error',
              })
              return
            }
            await transport.invoke(Commands.RecoverMagnetWithTorrent, {
              taskId: task.id,
              torrentBase64: torrent.base64,
            })
          } catch {
            toast.add({
              title: t(`${key}.torrentRecoveryFailed`),
              type: 'error',
            })
          } finally {
            setBusy(false)
          }
        }}
      />
    </div>
  )
}

export function OverviewTab({
  task,
  snapshotCache,
}: {
  task: DownloadTask
  snapshotCache?: TaskInspectorActivitySnapshotCache
}) {
  const { formatSpeed, formatBytes } = useByteFormat()

  const { t, i18n } = useTranslation()
  const media = isMediaTask(task)
  const progress = getDownloadProgress(task)
  const outputSize = getOutputSize(task)
  const transfer = getTransferMetrics(task)
  const eta = getTaskEta(task)
  const muxProgress = task.mediaProgress?.muxProgress ?? null
  const downSpeed = getTaskSpeed(task, 'downloadSpeed')
  const isBt = task.type === TaskType.Bt || task.type === TaskType.Magnet
  const metadataStage = isMagnetMetadataStage(task)
  const connections = getTaskConnections(task)
  const unavailable = t('panel.downloads.inspector.activity.notAvailable')
  const btDiagnosis = !isBt
    ? null
    : task.status === TaskStatus.FetchingMetadata
      ? t(
          connections !== null && connections > 0
            ? 'panel.downloads.inspector.btDiagnostics.metadataConnected'
            : 'panel.downloads.inspector.btDiagnostics.metadata'
        )
      : task.status === TaskStatus.Downloading &&
          downSpeed === 0 &&
          connections !== null
        ? connections > 0
          ? t('panel.downloads.inspector.btDiagnostics.connectedIdle')
          : t('panel.downloads.inspector.btDiagnostics.noConnectedPeers')
        : null
  return (
    <div className="flex flex-col gap-3">
      {task.status === TaskStatus.Error && (
        <ErrorPanel key={task.id} task={task} />
      )}
      {btDiagnosis && (
        <Alert>
          <AlertDescription>{btDiagnosis}</AlertDescription>
        </Alert>
      )}
      {task.status === TaskStatus.FetchingMetadata &&
        metadataStage &&
        task.instances.some(
          (instance) =>
            instance.phase === TaskInstancePhase.MagnetMetadataResolution
        ) && <RecoverMagnetButton key={task.id} task={task} />}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card title={t('panel.downloads.inspector.overview.transfer')}>
          <Row
            label={t('panel.downloads.inspector.overview.upSpeed')}
            value={media ? '—' : formatSpeed(task.uploadSpeed)}
          />
          <Row
            label={t('panel.downloads.inspector.overview.downSpeed')}
            value={
              media && downSpeed === null
                ? '—'
                : formatSpeed(task.downloadSpeed)
            }
          />
          {isBt && (
            <Row
              label={t('panel.downloads.inspector.overview.uploaded')}
              value={formatBytes(task.uploadedBytes)}
            />
          )}
          <Row
            label={t('panel.downloads.inspector.overview.downloaded')}
            value={
              metadataStage ? unavailable : formatBytes(task.downloadedBytes)
            }
          />
        </Card>
        <Card title={t('panel.downloads.inspector.overview.progress')}>
          {media && (
            <>
              <Row
                label={t('panel.downloads.media.stage')}
                value={<StatusPill status={task.status} task={task} />}
              />
              {task.mediaProgress?.phase === 'muxing' && (
                <Row
                  label={t('panel.downloads.media.muxProgress')}
                  value={
                    muxProgress === null
                      ? '—'
                      : `${mediaProgressPercent(muxProgress).toFixed(1)}%`
                  }
                />
              )}
              <Row
                label={t('panel.downloads.media.parts')}
                value={
                  task.mediaProgress
                    ? t('panel.downloads.media.partsFormat', {
                        completed: task.mediaProgress.download.completedParts,
                        total: task.mediaProgress.download.totalParts,
                      })
                    : '—'
                }
              />
              <Row
                label={t('panel.downloads.media.downloadSize')}
                value={
                  transfer.bytesTotal === null
                    ? '—'
                    : formatBytes(transfer.bytesTotal)
                }
              />
            </>
          )}
          <Row
            label={t(
              media
                ? 'panel.downloads.media.outputSize'
                : 'panel.downloads.inspector.overview.totalSize'
            )}
            value={outputSize === null ? '—' : formatBytes(outputSize)}
          />
          <Row
            label={t(
              media
                ? 'panel.downloads.media.downloadProgress'
                : 'panel.downloads.inspector.overview.percent'
            )}
            value={
              progress === null
                ? '—'
                : `${(media ? mediaProgressPercent(progress) : formatProgressPercent(progress, 1)).toFixed(1)}%`
            }
          />
          <Row
            label={t(
              media
                ? 'panel.downloads.media.downloadEta'
                : 'panel.downloads.inspector.overview.eta'
            )}
            value={eta === null ? '—' : formatDurationHMS(eta)}
          />
          {isBt && (
            <Row
              label={t('panel.downloads.inspector.overview.seedingTime')}
              value={
                <SeedingDuration
                  taskId={task.id}
                  snapshotCache={snapshotCache}
                />
              }
            />
          )}
        </Card>
        <Card title={t('panel.downloads.inspector.overview.network')}>
          {isBt ? (
            <>
              <Row
                label={t('panel.downloads.inspector.overview.peers')}
                value={connections ?? unavailable}
              />
              <Row
                label={t('panel.downloads.inspector.overview.seeds')}
                value={
                  connections !== null && task.bt?.seedsKnown
                    ? task.bt.seeds
                    : unavailable
                }
              />
              {task.bt && (
                <>
                  <Row
                    label={t('panel.downloads.inspector.overview.ratio')}
                    value={new Intl.NumberFormat(i18n.language, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }).format(task.bt.ratio)}
                  />
                  <Row
                    label={t('panel.downloads.inspector.overview.private')}
                    value={task.bt.isPrivate ? '✓' : '—'}
                  />
                </>
              )}
            </>
          ) : (
            <Row
              label={t('panel.downloads.inspector.overview.connections')}
              value={connections ?? unavailable}
            />
          )}
          {isBt && (
            <Row
              label={t('panel.downloads.inspector.btDiagnostics.dhtNodes')}
              value={t(
                'panel.downloads.inspector.btDiagnostics.dhtInEngineReport'
              )}
            />
          )}
          {isBt && (
            <>
              <Row
                label={t(
                  'panel.downloads.inspector.btDiagnostics.discoveredPeers'
                )}
                value={unavailable}
              />
              <Row
                label={t(
                  'panel.downloads.inspector.btDiagnostics.swarmDownloaders'
                )}
                value={unavailable}
              />
            </>
          )}
        </Card>
        <Card title={t('panel.downloads.inspector.overview.general')}>
          <Row
            label={t('panel.downloads.inspector.overview.type')}
            value={task.type.toUpperCase()}
          />
          {task.infoHash && (
            <Row
              label={t('panel.downloads.inspector.overview.infoHash')}
              value={
                <div className="flex items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger render={<span className="tabular-nums" />}>
                      {`${task.infoHash.slice(0, 6)}...${task.infoHash.slice(-6)}`}
                    </TooltipTrigger>
                    <TooltipContent side="left">{task.infoHash}</TooltipContent>
                  </Tooltip>

                  <CopyButton
                    variant="ghost"
                    className="has-[>svg]:px-0 p-0 h-[18px] w-[18px] rounded-md [&_svg:not([class*='size-'])]:size-3"
                    content={task.infoHash}
                  />
                </div>
              }
            />
          )}
          <Row
            label={t('panel.downloads.inspector.overview.createdAt')}
            value={
              <TaskTimestamp timestamp={task.createdAt} variant="inspector" />
            }
          />
          {task.status === TaskStatus.Completed && (
            <Row
              label={t('panel.downloads.inspector.overview.finishedAt')}
              value={
                <TaskTimestamp
                  timestamp={task.finishedAt}
                  variant="inspector"
                />
              }
            />
          )}
        </Card>
      </div>
    </div>
  )
}
