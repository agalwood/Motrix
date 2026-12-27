import { AudioIcon, MediaPlayIcon } from '@renderer/components/icons'
import { Empty, EmptyMedia, EmptyTitle } from '@renderer/components/ui/empty'
import { cn } from '@renderer/lib/utils'
import { useTranslation } from 'react-i18next'
import { useMediaPage } from './store'

export function MediaDropPrompt({ dragging }: { dragging: boolean }) {
  const { t } = useTranslation()
  const hasInput = useMediaPage((s) => !!s.input.trim())
  if (hasInput && !dragging) return null
  return (
    <Empty
      className={cn(
        'pointer-events-none min-h-0 gap-5 overflow-hidden rounded-2xl px-4 pt-0 pb-14 select-none motion-safe:transition-colors motion-reduce:transition-none [@media(max-height:480px)]:pb-2',
        dragging && 'bg-blue-500/5 ring-2 ring-inset ring-blue-500/40'
      )}
    >
      <EmptyMedia
        aria-hidden
        className="relative mb-0 h-20 w-28 [@media(max-height:420px)]:hidden"
      >
        <div
          className={cn(
            'absolute top-1 left-1 grid h-16 w-[5.25rem] place-items-center rounded-2xl bg-linear-to-br from-sky-300 via-blue-400 to-indigo-500 shadow-[0_6px_14px_-6px_#3662ad70,inset_0_1px_1px_#ffffff8c,inset_0_-1px_1px_#23447926] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out motion-reduce:transition-none',
            dragging ? '-translate-x-1 -translate-y-1 -rotate-12' : '-rotate-8'
          )}
        >
          <MediaPlayIcon
            className="ms-0.5 size-7 fill-white text-white"
            strokeWidth={1.5}
          />
        </div>
        <div
          className={cn(
            'absolute right-1 bottom-0 grid size-12 place-items-center rounded-[14px] bg-linear-to-br from-violet-300 to-violet-500 text-white shadow-[0_5px_12px_-4px_#4936a84d,inset_0_1px_1px_#ffffff9e,inset_0_-1px_1px_#49237933] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out motion-reduce:transition-none',
            dragging ? 'translate-x-1 -translate-y-1 rotate-12' : 'rotate-8'
          )}
        >
          <AudioIcon
            aria-hidden
            className="size-6 fill-current"
            strokeWidth={2.25}
          />
        </div>
      </EmptyMedia>
      <EmptyTitle
        id="media-drop-title"
        className="font-sans text-lg font-semibold tracking-tight text-foreground/80"
      >
        {t('mediaDownloads.dropLink')}
      </EmptyTitle>
    </Empty>
  )
}
