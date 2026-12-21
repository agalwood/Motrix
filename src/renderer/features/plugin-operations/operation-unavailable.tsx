import { ChevronRightIcon } from '@renderer/components/icons'
import { buttonVariants } from '@renderer/components/ui/button'
import type { OperationDescriptor } from '@shared/schemas/plugin-operations'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { OperationIcon } from './operation-icon'

export function OperationUnavailable({
  definition,
  reason,
  onNavigate,
}: {
  definition: OperationDescriptor['definition']
  reason: NonNullable<OperationDescriptor['unavailable']>
  onNavigate?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-start gap-3 rounded-xl border bg-card px-4 py-3 text-card-foreground">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <OperationIcon name={definition.icon} />
      </div>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_14rem] space-y-0.5 [overflow-wrap:anywhere]">
          <h3 className="text-sm font-medium leading-5">{definition.title}</h3>
          <p role="status" className="text-xs leading-5 text-muted-foreground">
            {t(`pluginOperations.${reason}`)}
          </p>
        </div>
        {reason === 'ffmpeg' && (
          <Link
            to="/settings/integration#integration-media"
            onClick={onNavigate}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {t('settings.integration.media.title')}
            <ChevronRightIcon aria-hidden className="size-3.5 rtl:rotate-180" />
          </Link>
        )}
      </div>
    </div>
  )
}
