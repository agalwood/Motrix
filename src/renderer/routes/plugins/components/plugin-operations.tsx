import { InfoIcon } from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import { OperationsBoundary } from '@renderer/features/plugin-operations/operation-boundary'
import { OperationSkeleton } from '@renderer/features/plugin-operations/operation-skeleton'
import { OperationUnavailable } from '@renderer/features/plugin-operations/operation-unavailable'
import { useOperationState } from '@renderer/features/plugin-operations/use-operation-state'
import type { PluginManifestDTO } from '@shared/types/plugin'
import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'

const OperationForm = lazy(
  () => import('@renderer/features/plugin-operations/operation-form')
)

export function hasPluginOperations(manifest: PluginManifestDTO): boolean {
  return !!manifest.contributes.operations?.items.length
}

export function PluginOperations({
  pluginId,
  enabled,
}: {
  pluginId: string
  enabled: boolean
}) {
  const { t } = useTranslation()
  const { snapshot, failed, retry } = useOperationState()
  const items = (snapshot?.descriptors ?? []).filter(
    (item) =>
      item.pluginId === pluginId &&
      item.definition.entries.some((entry) => entry.surface === 'plugin-detail')
  )
  const [activeId, setActiveId] = useState<string>()
  return (
    <section className="mx-auto w-full max-w-2xl space-y-6 py-2">
      {!snapshot && !failed && <OperationSkeleton />}
      {failed && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3">
          <InfoIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          <p
            role="alert"
            className="min-w-0 flex-1 text-sm text-muted-foreground"
          >
            {t('plugins.detail.operationsFailed')}
          </p>
          <Button size="sm" variant="outline" onClick={retry}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {items.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {items.map((item) => (
            <Button
              key={item.definition.id}
              size="sm"
              variant={
                (activeId ?? items[0]?.definition.id) === item.definition.id
                  ? 'default'
                  : 'outline'
              }
              onClick={() => setActiveId(item.definition.id)}
            >
              {item.definition.title}
            </Button>
          ))}
        </div>
      )}
      {items
        .filter(
          (item) => item.definition.id === (activeId ?? items[0]?.definition.id)
        )
        .map((item) => (
          <OperationsBoundary
            key={item.definition.id}
            message={t('plugins.detail.operationsFailed')}
            retry={t('common.retry')}
          >
            {item.unavailable || !enabled ? (
              <OperationUnavailable
                definition={item.definition}
                reason={item.unavailable ?? 'disabled'}
              />
            ) : (
              <Suspense fallback={<OperationSkeleton />}>
                <OperationForm
                  pluginId={pluginId}
                  operationId={item.definition.id}
                />
              </Suspense>
            )}
          </OperationsBoundary>
        ))}
    </section>
  )
}
