import { ChevronRightIcon } from '@renderer/components/icons'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function MediaAdvancedOptions({
  children,
  hasError,
}: {
  children: ReactNode
  hasError: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  return (
    <Collapsible
      open={open || hasError}
      onOpenChange={setOpen}
      className="border-t pt-1"
    >
      <CollapsibleTrigger
        type="button"
        className="group flex min-h-7 w-full items-center gap-1.5 rounded-sm px-1 text-start text-xs font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 rtl:-scale-x-100 motion-safe:transition-transform group-aria-expanded:rotate-90 rtl:group-aria-expanded:-rotate-90"
        />
        {t('settings.integration.media.advanced')}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-4 pb-2 pt-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}
