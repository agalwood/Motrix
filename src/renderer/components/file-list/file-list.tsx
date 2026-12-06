import { MiddleEllipsis } from '@renderer/components/desktop-kit/middle-ellipsis'
import type { VirtualListHandle } from '@renderer/components/desktop-kit/virtual-list/types'
import { VirtualList } from '@renderer/components/desktop-kit/virtual-list/virtual-list'
import {
  ChevronDownIcon,
  ChevronsUpDownIcon,
  ChevronUpIcon,
  SearchIcon,
  StatusFailedIcon,
} from '@renderer/components/icons'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import { useByteFormat } from '@renderer/hooks/use-byte-format'
import { cn } from '@renderer/lib/utils'
import { extractExtension } from '@shared/lib/path-ext'
import type { BaseFileRow } from '@shared/types/file-row'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const columns = [
  { id: 'name', className: 'min-w-0 flex-1' },
  { id: 'type', className: 'w-14 shrink-0' },
  { id: 'size', className: 'w-18 shrink-0 justify-end text-end' },
] as const
type FileSortColumn = (typeof columns)[number]['id']
type FileSort = { column: FileSortColumn; direction: 'asc' | 'desc' }

function searchablePath(path: string) {
  return path.replaceAll('\\', '/').normalize('NFC').toLowerCase()
}

function fileName(path: string) {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

interface FileListProps<T extends BaseFileRow = BaseFileRow> {
  files: T[]
  selectedIndices: number[]
  onSelectionChange?: (indices: number[]) => void
  readOnly?: boolean
  scrollbar?: 'native' | 'custom'
  className?: string
  /** Optional slot rendered in the sticky header's trailing area. */
  headerSlot?: ReactNode
  headerClassName?: string
  showColumnHeaders?: boolean
  searchAndSort?: boolean
  /** Optional trailing renderer per row (e.g. progress percent in detail). */
  renderRowTrailing?: (file: T) => ReactNode
  rowTrailingLabel?: string
  renderRowSize?: (file: T) => ReactNode
}

export function FileList<T extends BaseFileRow = BaseFileRow>({
  files,
  selectedIndices,
  onSelectionChange,
  readOnly = false,
  scrollbar = 'native',
  className,
  headerSlot,
  headerClassName,
  showColumnHeaders = true,
  searchAndSort = false,
  renderRowTrailing,
  rowTrailingLabel,
  renderRowSize,
}: FileListProps<T>) {
  const { formatBytes } = useByteFormat()

  const { t, i18n } = useTranslation()
  const minWidth = renderRowTrailing ? 'min-w-[384px]' : 'min-w-[320px]'
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<FileSort | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<VirtualListHandle>(null)
  const filter = searchAndSort ? searchablePath(query.trim()) : ''
  const collator = useMemo(
    () =>
      new Intl.Collator(i18n.resolvedLanguage, {
        numeric: true,
        sensitivity: 'base',
      }),
    [i18n.resolvedLanguage]
  )
  const visibleFiles = useMemo(() => {
    const filtered = filter
      ? files.filter((file) => searchablePath(file.path).includes(filter))
      : files
    if (!searchAndSort || !sort) return filtered

    const direction = sort.direction === 'asc' ? 1 : -1
    return filtered.toSorted((a, b) => {
      if (sort.column === 'size') return direction * (a.size - b.size)
      if (sort.column === 'type') {
        return (
          direction *
          collator.compare(extractExtension(a.path), extractExtension(b.path))
        )
      }
      return direction * collator.compare(fileName(a.path), fileName(b.path))
    })
  }, [collator, files, filter, searchAndSort, sort])

  const selectedSet = useMemo(() => new Set(selectedIndices), [selectedIndices])
  const allSelected =
    visibleFiles.length > 0 &&
    visibleFiles.every((file) => selectedSet.has(file.index))
  const someSelected =
    !allSelected &&
    (filter
      ? visibleFiles.some((file) => selectedSet.has(file.index))
      : selectedIndices.length > 0)

  const totalSelectedSize = useMemo(
    () =>
      files
        .filter((f) => selectedSet.has(f.index))
        .reduce((acc, f) => acc + f.size, 0),
    [files, selectedSet]
  )

  const summary = `${t('task.torrent.fileSelected', {
    count: selectedIndices.length,
  })} · ${formatBytes(totalSelectedSize)}`

  function toggleSelectAll() {
    if (readOnly || !onSelectionChange) return
    if (!filter) {
      onSelectionChange(allSelected ? [] : files.map((file) => file.index))
      return
    }

    const visibleIndices = new Set(visibleFiles.map((file) => file.index))
    onSelectionChange(
      allSelected
        ? selectedIndices.filter((index) => !visibleIndices.has(index))
        : [...new Set([...selectedIndices, ...visibleIndices])]
    )
  }

  function toggleFile(index: number) {
    if (readOnly || !onSelectionChange) return
    if (selectedSet.has(index)) {
      onSelectionChange(selectedIndices.filter((i) => i !== index))
    } else {
      onSelectionChange([...selectedIndices, index])
    }
  }

  function updateQuery(value: string) {
    setQuery(value)
    listRef.current?.scrollToOffset(0)
  }

  function toggleSort(column: FileSortColumn) {
    setSort((current) => {
      if (current?.column !== column) return { column, direction: 'asc' }
      if (current.direction === 'asc') return { column, direction: 'desc' }
      return null
    })
    listRef.current?.scrollToOffset(0)
  }

  return (
    <VirtualList<T>
      ref={listRef}
      scrollbar={scrollbar}
      items={visibleFiles}
      getId={(f) => String(f.index)}
      rowHeight={32}
      className={cn('h-full w-full', className)}
      renderHeader={() => (
        <div
          className={cn(
            'sticky top-0 z-10 border-b border-border bg-background px-3 py-2 text-xs text-muted-foreground',
            minWidth,
            headerClassName
          )}
        >
          {searchAndSort && (
            <InputGroup className="mb-2 h-7">
              <InputGroupAddon className="ps-2">
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchRef}
                type="text"
                inputMode="search"
                aria-label={t('task.torrent.searchFiles')}
                placeholder={t('task.torrent.searchFiles')}
                autoComplete="off"
                spellCheck={false}
                className="h-full text-xs md:text-xs"
                value={query}
                onChange={(event) => updateQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault()
                  }
                }}
              />
              {query && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={t('common.clearSearch')}
                    onClick={() => {
                      updateQuery('')
                      searchRef.current?.focus()
                    }}
                  >
                    <StatusFailedIcon aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
          )}
          <div className="flex items-center gap-2">
            {!readOnly && (
              <Checkbox
                checked={allSelected}
                indeterminate={someSelected}
                disabled={Boolean(filter) && visibleFiles.length === 0}
                onCheckedChange={toggleSelectAll}
                aria-label={t(
                  filter
                    ? 'task.torrent.selectMatching'
                    : 'task.torrent.selectAll'
                )}
              />
            )}
            <span className="min-w-0 flex-1 tabular-nums">{summary}</span>
            {headerSlot}
          </div>
          {showColumnHeaders && (
            <div className="mt-2 flex items-center gap-2 font-medium">
              <span className="size-4 shrink-0" aria-hidden="true" />
              {columns.map(({ id, className }) => {
                const label = t(`task.torrent.column.${id}`)
                if (!searchAndSort) {
                  return (
                    <span key={id} className={cn('truncate', className)}>
                      {label}
                    </span>
                  )
                }
                const direction = sort?.column === id ? sort.direction : null
                const SortIcon =
                  direction === 'asc'
                    ? ChevronUpIcon
                    : direction === 'desc'
                      ? ChevronDownIcon
                      : ChevronsUpDownIcon
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={direction !== null}
                    aria-label={
                      direction
                        ? t(`panel.downloads.sort.${direction}`, {
                            column: label,
                          })
                        : label
                    }
                    onClick={() => toggleSort(id)}
                    className={cn(
                      'flex min-w-0 items-center gap-0.5 rounded-sm text-start hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
                      className,
                      id === 'type' && 'w-22',
                      direction && 'text-foreground'
                    )}
                  >
                    <span className="truncate">{label}</span>
                    <SortIcon aria-hidden="true" className="size-3 shrink-0" />
                  </button>
                )
              })}
              {renderRowTrailing && (
                <span className="w-14 shrink-0 truncate text-end">
                  {rowTrailingLabel}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      renderEmpty={
        filter
          ? () => (
              <p
                role="status"
                className="p-3 text-center text-xs text-muted-foreground"
              >
                {t('task.torrent.noMatchingFiles')}
              </p>
            )
          : undefined
      }
      renderRow={({ item: file }) => {
        const isSelected = selectedSet.has(file.index)
        const extension = extractExtension(file.path)
        const fileType = extension.slice(1) || '—'
        return (
          <div
            className={cn(
              'flex h-full items-center gap-2 border-b border-border/50 px-3 transition-colors',
              minWidth,
              !readOnly && 'hover:bg-accent/40',
              isSelected && 'bg-accent/30'
            )}
          >
            <Checkbox
              checked={isSelected}
              onCheckedChange={() => toggleFile(file.index)}
              disabled={readOnly}
              aria-label={file.path}
            />
            <MiddleEllipsis
              text={file.path}
              dir="auto"
              maxChars={80}
              className="min-w-0 flex-1 font-sans! text-xs"
            />
            <span
              className={cn(
                'shrink-0 truncate text-xs text-muted-foreground',
                searchAndSort ? 'w-22' : 'w-14'
              )}
              dir="ltr"
              title={fileType}
            >
              {fileType}
            </span>
            <span className="w-18 shrink-0 truncate text-end text-xs tabular-nums text-muted-foreground">
              {renderRowSize ? renderRowSize(file) : formatBytes(file.size)}
            </span>
            {renderRowTrailing && (
              <span className="w-14 shrink-0 truncate text-end">
                {renderRowTrailing(file)}
              </span>
            )}
          </div>
        )
      }}
    />
  )
}
