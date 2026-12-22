import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { TaskStatus } from '@shared/types/task'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { dashboardTileViewport } from '../layout/dashboard-registry'

vi.mock('@renderer/hooks/use-task-list', () => ({
  useTaskList: () => ({
    tasks: [
      { id: '1', status: TaskStatus.Downloading },
      { id: '2', status: TaskStatus.Downloading },
      { id: '3', status: TaskStatus.Seeding },
      { id: '4', status: TaskStatus.Queued },
      { id: '5', status: TaskStatus.FetchingMetadata },
      { id: '6', status: TaskStatus.Error },
    ],
  }),
}))

const { ActiveTile } = await import('./active-tile')

const compactViewport = dashboardTileViewport('active', { w: 1, h: 1 })
const summaryViewport = dashboardTileViewport('active', { w: 2, h: 1 })
const detailedViewport = dashboardTileViewport('active', { w: 2, h: 2 })

describe('ActiveTile', () => {
  it('shows separate native check and synthesis slots in the active total', () => {
    render(
      <ActiveTile
        activeCount={19}
        viewport={detailedViewport}
        pools={{ download: 2, check: 5, seed: 9, synthesis: 3 }}
        waitingCount={7}
      />
    )
    const breakdown = within(screen.getByTestId('active-breakdown'))
    for (const value of [2, 5, 9, 3, 7])
      expect(breakdown.getByText(String(value))).toBeInTheDocument()
    expect(screen.getByText('19')).toBeInTheDocument()
  })

  it('keeps the primary count above the breakdown in summary', () => {
    render(<ActiveTile activeCount={4} viewport={summaryViewport} />)
    // Aggregates surfaced in the tile: Downloading=2, Waiting=2, Seeding=1
    expect(screen.getByText('4')).toBeInTheDocument() // primary KPI
    expect(screen.getByText(/Downloading|下载中/i)).toBeInTheDocument()
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/Waiting|等待/i)).toBeInTheDocument()
    expect(screen.getByText(/Seeding|做种/i)).toBeInTheDocument()
    expect(screen.queryByText(/Error|错误/i)).not.toBeInTheDocument()
    expect(screen.getByTestId('active-breakdown')).toHaveClass('grid-cols-3')
    const content = screen.getByTestId('active-content')
    expect(content).toHaveClass('flex-col')
    expect(content.firstElementChild).toHaveTextContent('4')
    expect(content.lastElementChild).toBe(
      screen.getByTestId('active-breakdown')
    )
  })

  it('adds a concise status breakdown below the primary count in compact content', () => {
    render(<ActiveTile activeCount={4} viewport={compactViewport} />)
    expect(screen.getByText('4')).toBeInTheDocument()
    const breakdown = screen.getByTestId('active-compact-breakdown')
    expect(
      within(breakdown)
        .getAllByRole('term')
        .map((term) => term.textContent)
    ).toEqual(['Downloading', 'Waiting', 'Seeding'])
    expect(
      within(breakdown)
        .getAllByRole('definition')
        .map((definition) => definition.textContent)
    ).toEqual(['2', '2', '1'])
    expect(screen.getByTestId('active-content').lastElementChild).toBe(
      breakdown
    )
    expect(screen.queryByTestId('active-breakdown')).not.toBeInTheDocument()
  })

  it('shows every status bucket in a square detailed viewport', () => {
    render(<ActiveTile activeCount={4} viewport={detailedViewport} />)
    expect(screen.getByText(/Error|错误/i)).toBeInTheDocument()
    expect(screen.getByTestId('active-breakdown')).toHaveClass('grid-cols-2')
    expect(screen.getByTestId('active-content')).toHaveClass('flex-col')
  })
})
