import {
  ExternalLinkIcon,
  FilesIcon,
  MagnetIcon,
} from '@renderer/components/icons'
import { Button } from '@renderer/components/ui/button'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { cn } from '@renderer/lib/utils'
import type { AddTaskPrefill } from '@shared/schemas/show-add-task-window'
import { useTranslation } from 'react-i18next'
import { DOWNLOADS_TABS, type DownloadsTab } from './filter'

const sources = [
  { key: 'link', icon: ExternalLinkIcon, prefill: { tab: 'links' } },
  {
    key: 'magnet',
    icon: MagnetIcon,
    prefill: { tab: 'links', inputHint: 'magnet' },
  },
  {
    key: 'torrent',
    icon: FilesIcon,
    prefill: { tab: 'torrent', source: 'file' },
  },
] satisfies ReadonlyArray<{
  key: string
  icon: typeof FilesIcon
  prefill: AddTaskPrefill
}>

export function DownloadsWorkspaceBar({
  tab,
  counts,
  onTabChange,
}: {
  tab: DownloadsTab
  counts: Record<DownloadsTab, number>
  onTabChange: (next: DownloadsTab) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className="flex shrink-0 flex-col gap-3 pb-3"
      data-slot="downloads-workspace-bar"
    >
      <div className="flex flex-wrap items-center gap-2">
        {sources.map(({ key, icon: Icon, prefill }, index) => (
          <Button
            key={key}
            size="sm"
            type="button"
            variant={index === 0 ? 'default' : 'outline'}
            className={
              index === 0
                ? 'bg-blue-700 text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500'
                : undefined
            }
            onClick={() => void openAddTaskDialog(prefill)}
          >
            <Icon data-icon="inline-start" />
            {t(`panel.downloads.addSource.${key}`)}
          </Button>
        ))}
      </div>
      <nav
        aria-label={t('panel.downloads.title')}
        className="flex flex-wrap items-center gap-1 border-b border-border"
        data-slot="downloads-filters"
      >
        {DOWNLOADS_TABS.filter(
          (key) => key !== 'active' || tab === 'active'
        ).map((key) => (
          <button
            key={key}
            type="button"
            aria-current={key === tab ? 'page' : undefined}
            className={cn(
              'flex h-8 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-2.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
              key === tab && 'border-blue-600 text-blue-700 dark:text-blue-300'
            )}
            onClick={() => onTabChange(key)}
          >
            {t(`panel.downloads.tab.${key}`)}
            <span className="rounded bg-muted px-1 text-[10px] tabular-nums">
              {counts[key]}
            </span>
          </button>
        ))}
      </nav>
    </div>
  )
}
