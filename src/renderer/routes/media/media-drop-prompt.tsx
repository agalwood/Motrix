import { Empty, EmptyMedia, EmptyTitle } from '@renderer/components/ui/empty'
import { cn } from '@renderer/lib/utils'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useMediaPage } from './store'

const icon1x = new URL('./icons/icon-media@1x.webp', import.meta.url).href
const icon2x = new URL('./icons/icon-media@2x.webp', import.meta.url).href

export function MediaDropPrompt({ dragging }: { dragging: boolean }) {
  const { t } = useTranslation()
  const hasInput = useMediaPage((s) => !!s.input.trim())
  if (hasInput && !dragging) return null
  return (
    <MediaEmptyState dragging={dragging}>
      <EmptyTitle
        id="media-drop-title"
        className="font-sans text-base font-semibold tracking-tight text-foreground/80"
      >
        {t('mediaDownloads.dropLink')}
      </EmptyTitle>
    </MediaEmptyState>
  )
}

export function MediaEmptyState({
  dragging = false,
  children,
}: {
  dragging?: boolean
  children: ReactNode
}) {
  return (
    <Empty
      className={cn(
        'min-h-min gap-1 rounded-2xl px-4 pt-0 pb-14 motion-safe:transition-colors motion-reduce:transition-none [@media(max-height:480px)]:pb-2',
        dragging &&
          'pointer-events-none bg-blue-500/5 ring-2 ring-inset ring-blue-500/40'
      )}
    >
      <EmptyMedia className="pointer-events-none mb-0 shrink-0 select-none [@media(max-height:420px)]:hidden">
        <img
          src={icon1x}
          srcSet={`${icon1x} 1x, ${icon2x} 2x`}
          width={128}
          height={128}
          alt=""
          draggable={false}
          className={cn(
            'brightness-90 contrast-[1.12] saturate-[1.2] drop-shadow-[0_1px_1px_rgb(15_23_42/0.12)] dark:filter-none',
            'motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out motion-reduce:transition-none',
            dragging &&
              'motion-safe:-translate-y-1 motion-safe:scale-105 motion-reduce:translate-y-0 motion-reduce:scale-100'
          )}
        />
      </EmptyMedia>
      {children}
    </Empty>
  )
}
