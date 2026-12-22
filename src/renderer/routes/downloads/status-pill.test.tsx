import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { StatusPill } from './status-pill'
import {
  getTaskConnections,
  getTaskEta,
  getTaskSpeed,
} from './task-column-values'
import { TaskProgress } from './task-progress'

describe('native task phases', () => {
  it('distinguishes a live check from download progress, pause intent and terminal state', () => {
    const task = makeDownloadTask({
      status: TaskStatus.Paused,
      progress: 0.75,
      scheduling: {
        pool: 'check',
        waiting: false,
        paused: true,
        checkedPieces: 1,
        totalPieces: 4,
      },
    })
    const { rerender } = render(
      <>
        <StatusPill task={task} status={task.status} />
        <TaskProgress task={task} showPhase={false} />
      </>
    )
    expect(screen.getByTestId('task-status-pill')).toHaveTextContent(
      'Checking 25% · Paused'
    )
    expect(screen.getByText('25.0%')).toBeInTheDocument()
    expect(task.progress).toBe(0.75)
    rerender(<StatusPill task={task} status={TaskStatus.Completed} />)
    expect(screen.getByTestId('task-status-pill')).toHaveTextContent(
      'Completed'
    )
  })

  it.each([
    ['seed', 'Waiting to seed'],
    ['check', 'Waiting to check'],
    ['synthesis', 'Waiting to merge'],
  ] as const)(
    'labels the %s queue without live transfer metrics',
    (pool, label) => {
      const task = makeDownloadTask({
        status: pool === 'seed' ? TaskStatus.Seeding : TaskStatus.Downloading,
        scheduling: { pool, waiting: true, paused: false },
      })
      render(<StatusPill task={task} status={task.status} />)
      expect(screen.getByTestId('task-status-pill')).toHaveTextContent(label)
      expect(getTaskConnections(task)).toBeNull()
      expect(getTaskEta(task)).toBeNull()
      expect(getTaskSpeed(task, 'downloadSpeed')).toBeNull()
    }
  )
})
