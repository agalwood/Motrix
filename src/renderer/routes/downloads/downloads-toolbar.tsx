import { useCompactHeader } from '@renderer/components/desktop-kit/hooks/use-compact-header'
import type { SelectionStore } from '@renderer/components/desktop-kit/selection/types'
import { Toolbar } from '@renderer/components/desktop-kit/toolbar/toolbar'
import { ToolbarGroup } from '@renderer/components/desktop-kit/toolbar/toolbar-group'
import { RefreshIcon } from '@renderer/components/icons'
import type { DownloadTask } from '@shared/types/task'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DownloadsToolbarButton } from './downloads-toolbar-button'
import {
  FilterSearchCommand,
  type FilterSearchCommandProps,
} from './filter-search-command'
import { InspectorToggle, ListViewMenu } from './list-view-menu'
import { TaskActionsMenu } from './task-actions-menu'
import { useTaskInspectorState } from './use-task-inspector-state'

// Match the 30px / 24px targets, 4px gaps and capsule padding in both densities.
const actionWidth = (count: number, compact: boolean) =>
  count * (compact ? 24 : 30) + (count - 1) * 4 + 6
const SEARCH_WIDTH = 230
const GROUP_GAP = 8

export function toolbarActionCount(
  width: number,
  expanded: boolean,
  previous = 3,
  compact = false
): number {
  const searchWidth = expanded ? SEARCH_WIDTH : actionWidth(1, compact)
  for (const count of [3, 2]) {
    // Reserve 8px before restoring an item so resizing near a threshold is stable.
    const reserve = count > previous ? 8 : 0
    if (
      width >=
      actionWidth(count, compact) + GROUP_GAP + searchWidth + reserve
    )
      return count
  }
  return 1
}

export function DownloadsToolbar({
  tasks,
  selection,
  onHideInspector,
  onRefresh,
  refreshDisabled,
  ...searchProps
}: Omit<FilterSearchCommandProps, 'expanded' | 'onExpandedChange' | 'width'> & {
  tasks: readonly DownloadTask[]
  selection: SelectionStore<DownloadTask>
  onHideInspector: () => void
  onRefresh: () => void
  refreshDisabled: boolean
}) {
  const compact = useCompactHeader()
  const { t } = useTranslation()
  const inspector = useTaskInspectorState(selection, tasks)
  const rootRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const viewRef = useRef<HTMLButtonElement>(null)
  const inspectorRef = useRef<HTMLButtonElement>(null)
  const [searchRequested, setSearchRequested] = useState(false)
  const expanded =
    searchRequested ||
    Boolean(searchProps.query.trim()) ||
    searchProps.types.length > 0
  const [width, setWidth] = useState(400)
  const [count, setCount] = useState(3)
  const [viewMenuOpen, setViewMenuOpen] = useState(false)

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const measure = () => {
      const available = root.getBoundingClientRect().width
      if (available > 0) setWidth(available)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  const desktop = __MOTRIX_TARGET__ === 'electron'
  const availableWidth = width - (desktop ? (compact ? 24 : 30) + 4 : 0)

  useLayoutEffect(() => {
    // Keep an open menu anchored until it closes. The field can shrink while
    // a user resizes the window with that menu open.
    if (viewMenuOpen) return
    const next = toolbarActionCount(availableWidth, expanded, count, compact)
    if (next === count) return
    const focused = document.activeElement
    if (
      (next < 3 && focused === viewRef.current) ||
      (next < 2 && focused === inspectorRef.current)
    ) {
      moreRef.current?.focus({ preventScroll: true })
    }
    setCount(next)
  }, [availableWidth, expanded, count, compact, viewMenuOpen])

  return (
    <Toolbar
      label={t('nav.downloads')}
      ref={rootRef}
      data-slot="downloads-toolbar"
      data-density={compact ? 'compact' : 'standard'}
      data-visible-actions={count}
      className="flex min-w-0 flex-1 items-center justify-end gap-2"
    >
      <ToolbarGroup data-slot="downloads-action-group">
        {desktop && (
          <DownloadsToolbarButton
            label={t('panel.downloads.action.refreshFiles')}
            onClick={onRefresh}
            disabled={refreshDisabled}
          >
            <RefreshIcon aria-hidden="true" />
          </DownloadsToolbarButton>
        )}
        <TaskActionsMenu
          tasks={tasks}
          selection={selection}
          onHideInspector={onHideInspector}
          triggerRef={moreRef}
        />
        {count === 3 && (
          <ListViewMenu triggerRef={viewRef} onOpenChange={setViewMenuOpen} />
        )}
        {count >= 2 && (
          <InspectorToggle
            triggerRef={inspectorRef}
            onHide={onHideInspector}
            visible={inspector.open}
            disabled={inspector.selected.length === 0}
          />
        )}
      </ToolbarGroup>
      <FilterSearchCommand
        {...searchProps}
        expanded={expanded}
        onExpandedChange={setSearchRequested}
        width={Math.max(
          80,
          Math.min(
            SEARCH_WIDTH,
            availableWidth - actionWidth(count, compact) - GROUP_GAP
          )
        )}
      />
    </Toolbar>
  )
}
