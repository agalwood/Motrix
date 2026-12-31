import { Toolbar as ToolbarPrimitive } from '@base-ui/react/toolbar'
import { RedownloadOverwriteDialogHost } from '@renderer/routes/downloads/inspector/redownload-overwrite-dialog-host'
import { useRedownloadOverwriteStore } from '@renderer/routes/downloads/inspector/redownload-overwrite-store'
import { RemoveTasksDialogHost } from '@renderer/routes/downloads/inspector/remove-tasks-dialog-host'
import { useRemoveTasksStore } from '@renderer/routes/downloads/inspector/remove-tasks-store'
import { render as renderBase } from '@testing-library/react'
import type { ReactElement } from 'react'
import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { createSelectionStore } from '@renderer/components/desktop-kit/selection/create-selection-store'
import { toast } from '@renderer/components/ui/toast'
import { menuActionEnabled } from '@renderer/features/application-menu/task-context'
import { openAddTaskDialog } from '@renderer/lib/open-add-task-dialog'
import { openMagnetFileSelection } from '@renderer/lib/open-magnet-file-selection'
import {
  resetTaskOutputMissingState,
  useTaskOutputMissingStore,
} from '@renderer/lib/task-output-missing'
import { transport } from '@renderer/lib/transport'
import { CommandIds } from '@shared/commands-catalog'
import { DownloadErrorCode, ErrorCode } from '@shared/errors'
import { Commands } from '@shared/protocol/commands'
import { TransportError } from '@shared/protocol/errors'
import { Queries } from '@shared/protocol/queries'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus, TaskType } from '@shared/types/task'
import { holdExitAnimation } from '@test-utils/hold-exit-animation'
import { makeDownloadTask } from '@test-utils/task'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskActionsMenu } from './task-actions-menu'
import { useDownloadsView } from './view-preferences'

function render(element: ReactElement) {
  return renderBase(
    <>
      <RemoveTasksDialogHost />
      <RedownloadOverwriteDialogHost />
      {element}
    </>
  )
}
beforeEach(() => {
  useRemoveTasksStore.setState({ open: false, targets: [], busy: false })
  useRedownloadOverwriteStore.setState({
    open: false,
    target: null,
    busy: false,
  })
})

// Queue actions have their own tests; keep their snapshot query out of the
// exact transport call sequences asserted here.
vi.mock('./queue-menu-items', () => ({ useQueueMenuItems: () => null }))
vi.mock('@renderer/features/plugin-operations/operation-task-menu', () => ({
  OperationTaskMenuItems: () => null,
}))

vi.mock('@renderer/lib/transport', () => ({
  transport: {
    invoke: vi.fn().mockResolvedValue({ failed: [] }),
    platform: 'darwin',
  },
}))
vi.mock('@renderer/components/ui/toast', () => ({
  toast: { add: vi.fn(), update: vi.fn() },
}))
const menuContext = vi.hoisted(() => ({ listeners: new Set<() => void>() }))
vi.mock(
  '@renderer/features/application-menu/task-context',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@renderer/features/application-menu/task-context')
    >()),
    menuActionEnabled: vi.fn(() => false),
    subscribeMenuContext: (listener: () => void) => {
      menuContext.listeners.add(listener)
      return () => menuContext.listeners.delete(listener)
    },
  })
)
vi.mock('@renderer/lib/open-add-task-dialog', () => ({
  openAddTaskDialog: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@renderer/lib/open-magnet-file-selection', () => ({
  openMagnetFileSelection: vi.fn().mockResolvedValue(true),
}))
const tasks = ['a', 'b', 'c'].map((id) =>
  makeDownloadTask({ id, name: id, status: TaskStatus.Paused })
)
beforeEach(() => {
  vi.clearAllMocks()
  resetTaskOutputMissingState()
  vi.mocked(menuActionEnabled).mockReturnValue(false)
  vi.mocked(transport).platform = 'darwin'
  useDownloadsView.setState({
    inspectorVisible: false,
    inspectorTab: 'overview',
  })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

function setup(context = true, items = tasks) {
  const selection = createSelectionStore<DownloadTask>((task) => task.id)
  selection.getState().setItems(items)
  if (items[0]) selection.getState().select(items[0].id)
  if (items[1]) selection.getState().toggle(items[1].id)
  const menu = (
    <TaskActionsMenu tasks={items} selection={selection}>
      {context ? (
        <div data-testid="context-list">
          {items.map((task) => (
            <div data-task-id={task.id} key={task.id}>
              {task.name}
            </div>
          ))}
        </div>
      ) : undefined}
    </TaskActionsMenu>
  )
  render(context ? menu : <ToolbarPrimitive.Root>{menu}</ToolbarPrimitive.Root>)
  return selection
}

describe('TaskActionsMenu', () => {
  it.each([true, false])(
    'keeps captured actions through dismissal after selection changes (context: %s)',
    async (context) => {
      const selection = setup(context)
      if (context) fireEvent.contextMenu(screen.getByTestId('context-list'))
      else await userEvent.click(screen.getByRole('button', { name: 'More' }))
      const menu = await screen.findByRole('menu')
      const content = menu.textContent
      const finish = holdExitAnimation(menu)
      act(() => selection.getState().clearSelection())
      fireEvent.keyDown(menu, { key: 'Escape' })
      await waitFor(() => expect(menu).toHaveAttribute('data-closed'))
      expect(menu.textContent).toBe(content)
      await finish()
    }
  )
  it.each([true, false])(
    're-downloads the selected completed task after confirmation (context menu: %s)',
    async (context) => {
      const task = makeDownloadTask({
        id: 'completed',
        name: 'Completed.bin',
        status: TaskStatus.Completed,
        uris: ['https://example.test/Completed.bin'],
        saveDir: '/downloads',
        finalName: 'Completed.bin',
        finalPath: '/downloads/Completed.bin',
      })
      setup(context, [task])
      vi.mocked(transport.invoke)
        .mockResolvedValueOnce({ exists: true })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ok: true })
      if (context) fireEvent.contextMenu(screen.getByText(task.name))
      else await userEvent.click(screen.getByRole('button', { name: 'More' }))
      fireEvent.click(
        await screen.findByRole('menuitem', {
          name: 'Re-download',
        })
      )
      const dialog = await screen.findByRole('alertdialog', {
        name: 'File Already Exists',
      })
      expect(dialog).toHaveTextContent(task.name)
      expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
        Queries.CheckTaskFileExists,
        { taskId: task.id }
      )
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Re-download' })
      )
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledWith(
          Commands.CreateTask,
          expect.objectContaining({
            uris: task.uris,
            saveDir: task.saveDir,
            filename: task.finalName,
          })
        )
      )
      await waitFor(() =>
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      )
    }
  )

  it.each([true, false])(
    'offers editing before re-download on Alt-click (context menu: %s)',
    async (context) => {
      const task = makeDownloadTask({
        id: 'completed',
        name: 'Completed.bin',
        status: TaskStatus.Completed,
        uris: ['https://example.test/Completed.bin'],
        saveDir: '/downloads',
        finalName: 'Completed.bin',
      })
      setup(context, [task])
      vi.mocked(transport.invoke).mockResolvedValueOnce(null)
      if (context) fireEvent.contextMenu(screen.getByText(task.name))
      else await userEvent.click(screen.getByRole('button', { name: 'More' }))
      fireEvent.click(
        await screen.findByRole('menuitem', {
          name: 'Re-download',
        }),
        { altKey: true }
      )
      await waitFor(() =>
        expect(openAddTaskDialog).toHaveBeenCalledWith(
          expect.objectContaining({
            urls: task.uris[0],
            saveDir: task.saveDir,
            filename: task.finalName,
          })
        )
      )
      expect(transport.invoke).not.toHaveBeenCalledWith(
        Commands.CreateTask,
        expect.anything()
      )
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    }
  )

  it('disables the inspector menu and shortcut without changing the saved intent when selection is empty', async () => {
    const selection = setup(false)
    act(() => {
      useDownloadsView.getState().setInspectorVisible(true)
      selection.getState().clearSelection()
    })
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    const item = await screen.findByRole('menuitem', { name: 'Show Inspector' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'i', metaKey: true })
    expect(useDownloadsView.getState().inspectorVisible).toBe(true)
  })

  it.each([
    ['Pause All', CommandIds.TaskPauseAll, Commands.PauseAllTasks],
    ['Resume All', CommandIds.TaskResumeAll, Commands.ResumeAllTasks],
  ] as const)(
    'runs %s for the whole instance even when the current list has no selection',
    async (label, commandId, command) => {
      vi.mocked(menuActionEnabled).mockImplementation((id) => id === commandId)
      setup(false, [])
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'More' }))
      await user.click(await screen.findByRole('menuitem', { name: label }))
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(command)
      )
    }
  )

  it('updates global action availability while the menu is open', async () => {
    setup(false, [])
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    const pause = await screen.findByRole('menuitem', { name: 'Pause All' })
    const resume = screen.getByRole('menuitem', { name: 'Resume All' })
    expect(pause).toHaveAttribute('aria-disabled', 'true')
    expect(resume).toHaveAttribute('aria-disabled', 'true')
    for (const command of [CommandIds.TaskPauseAll, CommandIds.TaskResumeAll]) {
      act(() => {
        vi.mocked(menuActionEnabled).mockImplementation((id) => id === command)
        for (const listener of menuContext.listeners) listener()
      })
      const enabled = command === CommandIds.TaskPauseAll ? pause : resume
      const disabled = command === CommandIds.TaskPauseAll ? resume : pause
      expect(enabled).not.toHaveAttribute('aria-disabled', 'true')
      expect(disabled).toHaveAttribute('aria-disabled', 'true')
    }
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('reports partial and whole-command failures from global actions', async () => {
    vi.mocked(menuActionEnabled).mockReturnValue(true)
    setup(false, [])
    const user = userEvent.setup()
    vi.mocked(transport.invoke).mockResolvedValueOnce({
      succeeded: ['a'],
      failed: [{ taskId: 'b', reason: 'Unavailable' }],
    })
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Pause All' }))
    await waitFor(() =>
      expect(toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'warning' })
      )
    )
    vi.mocked(transport.invoke).mockRejectedValueOnce(new Error('Disconnected'))
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.click(
      await screen.findByRole('menuitem', { name: 'Resume All' })
    )
    await waitFor(() =>
      expect(toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', description: 'Disconnected' })
      )
    )
  })

  it('opens a new task from an empty list without empty task groups', async () => {
    setup(true, [])
    fireEvent.contextMenu(screen.getByTestId('context-list'))
    const item = await screen.findByRole('menuitem', { name: 'New Task…' })
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(screen.queryByRole('separator')).not.toBeInTheDocument()
    fireEvent.click(item)
    await waitFor(() => expect(openAddTaskDialog).toHaveBeenCalledWith())
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('keeps the selected batch when creating from a row or list whitespace', async () => {
    const selection = setup()
    const user = userEvent.setup()
    for (const target of [
      screen.getByText('b'),
      screen.getByTestId('context-list'),
    ]) {
      fireEvent.contextMenu(target)
      const item = await screen.findByRole('menuitem', { name: 'New Task…' })
      expect(screen.getAllByRole('menuitem').at(-2)).toBe(item)
      await user.click(item)
      await waitFor(() =>
        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      )
      expect(selection.getState().committedSelectedIds).toEqual(
        new Set(['a', 'b'])
      )
    }
    expect(openAddTaskDialog).toHaveBeenCalledTimes(2)
    expect(transport.invoke).not.toHaveBeenCalled()
  })

  it('reports a failure to open the new task window', async () => {
    setup(true, [])
    vi.mocked(openAddTaskDialog).mockRejectedValueOnce(
      new Error('Window unavailable')
    )
    fireEvent.contextMenu(screen.getByTestId('context-list'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New Task…' }))
    await waitFor(() =>
      expect(toast.add).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          description: 'Window unavailable',
        })
      )
    )
  })

  it('keeps view controls available without a selection and exposes details by keyboard', async () => {
    const user = userEvent.setup()
    const selection = setup(false)
    act(() => {
      selection.getState().clearSelection()
      useDownloadsView.getState().setInspectorVisible(false)
    })
    const trigger = screen.getByRole('button', { name: 'More' })
    expect(trigger).toBeEnabled()
    await user.click(trigger)
    expect(
      await screen.findByRole('menuitem', { name: 'List View' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('menuitem', { name: 'Copy URL' })
    ).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    act(() => selection.getState().select('a'))
    expect(trigger).toBeEnabled()
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await user.click(
      await screen.findByRole('menuitem', { name: 'Show Inspector' })
    )
    expect(useDownloadsView.getState().inspectorVisible).toBe(true)
    expect(selection.getState().selectedIds).toEqual(new Set(['a']))
  })
  it.each([TaskStatus.Completed, TaskStatus.Finalizing, TaskStatus.Error])(
    'omits empty transfer/queue groups without adjacent separators for %s tasks',
    async (status) => {
      setup(true, [
        makeDownloadTask({ id: 'a', name: 'a', status, type: TaskType.Http }),
      ])
      fireEvent.contextMenu(screen.getByText('a'))
      const menu = await screen.findByRole('menu')
      expect(
        screen.queryByRole('menuitem', { name: 'Move Up in Queue' })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole('menuitem', { name: 'Move Down in Queue' })
      ).not.toBeInTheDocument()
      const roles = [
        ...menu.querySelectorAll('[role="menuitem"], [role="separator"]'),
      ].map((element) => element.getAttribute('role'))
      expect(roles[0]).toBe('menuitem')
      expect(roles.at(-1)).toBe('menuitem')
      for (const [index, role] of roles.entries()) {
        if (role === 'separator') expect(roles[index + 1]).toBe('menuitem')
      }
    }
  )
  it('copies the captured batch as one clipboard write after selection changes', async () => {
    const selection = setup(
      true,
      tasks.map((task) => ({
        ...task,
        uris: [`https://example.test/${task.id}`],
      }))
    )
    fireEvent.contextMenu(screen.getByText('b'))
    const item = await screen.findByRole('menuitem', { name: 'Copy URLs' })
    act(() => selection.getState().select('c'))
    fireEvent.click(item)
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'https://example.test/a\nhttps://example.test/b'
      )
    )
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
  })
  it('copies the final file path and reports clipboard failures', async () => {
    setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        finalPath: '/downloads/final.bin',
        diskPath: '/downloads/partial.bin',
      }),
    ])
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
      new Error('Clipboard denied')
    )
    fireEvent.contextMenu(screen.getByText('a'))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy file path' })
    )
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        '/downloads/final.bin'
      )
    )
    await waitFor(() =>
      expect(toast.add).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' })
      )
    )
    expect(toast.add).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' })
    )
  })
  it('copies a native Windows UNC path for an existing external task', async () => {
    vi.mocked(transport).platform = 'win32'
    setup(true, [
      makeDownloadTask({
        id: 'unc',
        name: 'Model',
        finalPath: '//nas/share//模型 文件.bin',
      }),
    ])
    fireEvent.contextMenu(screen.getByText('Model'))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy file path' })
    )
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(
        '\\\\nas\\share\\模型 文件.bin'
      )
    )
  })
  it('opens file selection for a magnet whose metadata is ready', async () => {
    setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        type: TaskType.Magnet,
        status: TaskStatus.MetadataReady,
      }),
    ])
    fireEvent.contextMenu(screen.getByText('a'))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Select files' })
    )
    await waitFor(() =>
      expect(openMagnetFileSelection).toHaveBeenCalledWith('a')
    )
  })
  it('preserves multi-selection when right-clicking a selected task and sends one batch', async () => {
    const selection = setup()
    fireEvent.contextMenu(screen.getByText('b'))
    await screen.findByRole('menuitem', { name: 'Resume' })
    expect([...selection.getState().committedSelectedIds]).toEqual(['a', 'b'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resume' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.ResumeTasks, [
        'a',
        'b',
      ])
    )
  })
  it('targets only an unselected context row', async () => {
    const selection = setup()
    fireEvent.contextMenu(screen.getByText('c'))
    await screen.findByRole('menuitem', { name: 'Resume' })
    expect([...selection.getState().committedSelectedIds]).toEqual(['c'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resume' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.ResumeTasks, ['c'])
    )
  })
  it('keeps the removal confirmation bound to the original batch after selection changes', async () => {
    const user = userEvent.setup()
    const selection = setup()
    fireEvent.contextMenu(screen.getByText('b'))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    act(() => selection.getState().select('c'))
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.RemoveTasks, {
        taskIds: ['a', 'b'],
        deleteWithFiles: false,
      })
    )
  })
  it.each([
    ['up', 'Move Up in Queue'],
    ['down', 'Move Down in Queue'],
    ['top', 'Move to Front'],
    ['bottom', 'Move to Back'],
  ] as const)(
    'moves the captured selection %s through the queue submenu',
    async (direction, label) => {
      const user = userEvent.setup()
      setup()
      vi.mocked(transport.invoke).mockResolvedValueOnce({
        moved: ['a', 'b'],
        unchanged: [],
        failed: [],
      })
      fireEvent.contextMenu(screen.getByText('b'))
      await user.click(
        await screen.findByRole('menuitem', { name: 'Download order' })
      )
      fireEvent.click(await screen.findByRole('menuitem', { name: label }))
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledWith(Commands.MoveTasks, {
          taskIds: ['a', 'b'],
          direction,
        })
      )
    }
  )

  it('opens the captured completed file by task id and reports failures', async () => {
    setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        status: TaskStatus.Completed,
        fileCount: 1,
        finalPath: '/downloads/a.bin',
      }),
    ])
    vi.mocked(transport.invoke).mockRejectedValueOnce(
      new TransportError(ErrorCode.TaskOpenAppFailed, 'Application removed')
    )
    fireEvent.contextMenu(screen.getByText('a'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open file' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.OpenTaskFile, {
        taskId: 'a',
      })
    )
    await waitFor(() =>
      expect(toast.add).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Could not open file',
          description:
            'The system could not open this file. Check that its default app is still installed, or use Open folder to choose another app.',
          type: 'error',
        })
      )
    )
  })

  it.each([TaskStatus.Downloading, TaskStatus.Finalizing, TaskStatus.Error])(
    'does not offer to open a %s output',
    async (status) => {
      setup(true, [
        makeDownloadTask({
          id: 'a',
          name: 'a',
          status,
          fileCount: 1,
          finalPath: '/downloads/a.bin',
        }),
      ])
      fireEvent.contextMenu(screen.getByText('a'))
      await screen.findByRole('menu')
      expect(
        screen.queryByRole('menuitem', { name: 'Open file' })
      ).not.toBeInTheDocument()
    }
  )

  it('opens file selection on the original task after the selection changes', async () => {
    const selection = setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        type: TaskType.Bt,
        status: TaskStatus.Paused,
        fileCount: 3,
      }),
      makeDownloadTask({ id: 'b', name: 'b' }),
    ])
    act(() => selection.getState().select('a'))
    fireEvent.contextMenu(screen.getByText('a'))
    const item = await screen.findByRole('menuitem', { name: 'Choose files…' })
    act(() => selection.getState().select('b'))
    fireEvent.click(item)
    expect(useDownloadsView.getState()).toMatchObject({
      inspectorVisible: true,
      inspectorTab: 'files',
    })
    expect(selection.getState().committedSelectedIds).toEqual(new Set(['a']))
    expect(openMagnetFileSelection).not.toHaveBeenCalled()
  })

  it('copies only captured errors with translated reasons and technical details', async () => {
    const selection = setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        status: TaskStatus.Error,
        errorCode: DownloadErrorCode.DiskFull,
        errorMessage: 'ENOSPC',
      }),
      makeDownloadTask({ id: 'b', name: 'b', status: TaskStatus.Completed }),
    ])
    fireEvent.contextMenu(screen.getByText('a'))
    const item = await screen.findByRole('menuitem', {
      name: 'Copy error information',
    })
    act(() => selection.getState().select('b'))
    fireEvent.click(item)
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
    )
    const text = vi.mocked(navigator.clipboard.writeText).mock.calls[0][0]
    expect(text).toContain('Task ID: a')
    expect(text).toContain('DL_DISK_FULL')
    expect(text).toContain('ENOSPC')
    expect(text).not.toContain('Task ID: b')
  })

  it('exposes the same actions through the toolbar while the inspector is hidden', async () => {
    setup(false)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Resume' }))
    await waitFor(() =>
      expect(transport.invoke).toHaveBeenCalledWith(Commands.ResumeTasks, [
        'a',
        'b',
      ])
    )
  })
})

describe('organized task menu and keyboard actions', () => {
  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])(
    'preserves Shift on Remove (context menu: %s, shift: %s)',
    async (context, shift) => {
      setup(context)
      if (context) fireEvent.contextMenu(screen.getByText('b'))
      else await userEvent.click(screen.getByRole('button', { name: 'More' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }), {
        shiftKey: shift,
      })
      const checkbox = await screen.findByRole('checkbox')
      expect(checkbox).toHaveAttribute('aria-checked', String(shift))
      expect(transport.invoke).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
          Commands.RemoveTasks,
          {
            taskIds: ['a', 'b'],
            deleteWithFiles: shift,
          }
        )
      )
    }
  )

  it.each(['darwin', 'win32', 'linux'] as const)(
    'prechecks files for the shifted removal shortcut on %s without deleting immediately',
    async (platform) => {
      vi.mocked(transport).platform = platform
      setup()
      const list = screen.getByTestId('context-list')
      const shortcut = {
        key: platform === 'darwin' ? 'Backspace' : 'Delete',
        metaKey: platform === 'darwin',
      }
      fireEvent.keyDown(list, { ...shortcut, shiftKey: true })
      expect(await screen.findByRole('checkbox')).toHaveAttribute(
        'aria-checked',
        'true'
      )
      expect(transport.invoke).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() =>
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      )
      fireEvent.keyDown(list, shortcut)
      expect(await screen.findByRole('checkbox')).toHaveAttribute(
        'aria-checked',
        'false'
      )
      expect(transport.invoke).not.toHaveBeenCalled()
    }
  )

  it('groups completed-task access, clipboard, creation and removal in that order', async () => {
    setup(true, [
      makeDownloadTask({
        id: 'a',
        name: 'a',
        status: TaskStatus.Completed,
        fileCount: 1,
        diskPath: '/downloads/a.bin',
        finalPath: '/downloads/a.bin',
      }),
    ])
    fireEvent.contextMenu(screen.getByText('a'))
    const menu = await screen.findByRole('menu')
    const groups = [...menu.querySelectorAll('[role="group"]')].map((group) =>
      [...group.querySelectorAll('[role="menuitem"]')].map((item) =>
        [...item.childNodes]
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join('')
      )
    )
    expect(groups).toEqual([
      ['Open file', 'Open folder', 'Check file status', 'Show Inspector'],
      ['Re-download'],
      ['Copy URL', 'Copy file path'],
      ['New Task…'],
      ['Remove'],
    ])
    expect(screen.getByRole('menuitem', { name: 'Copy URL' })).toHaveAttribute(
      'aria-keyshortcuts',
      'Meta+C'
    )
    expect(
      screen.getByRole('menuitem', { name: 'Show Inspector' })
    ).toHaveAttribute('aria-keyshortcuts', 'Meta+I')
    expect(
      menu.querySelector('[data-slot="dropdown-menu-shortcut"]')
    ).toHaveAttribute('aria-hidden', 'true')
    expect(
      screen.getByRole('menuitem', { name: 'Open file' })
    ).not.toHaveAttribute('aria-keyshortcuts')
  })

  it.each(['darwin', 'win32', 'linux'] as const)(
    'copies the selected batch once with the %s primary modifier',
    async (platform) => {
      vi.mocked(transport).platform = platform
      setup(
        true,
        tasks.map((task) => ({
          ...task,
          uris: [`https://example.test/${task.id}`],
        }))
      )
      fireEvent.keyDown(screen.getByTestId('context-list'), {
        key: 'c',
        metaKey: platform === 'darwin',
        ctrlKey: platform !== 'darwin',
      })
      await waitFor(() =>
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          'https://example.test/a\nhttps://example.test/b'
        )
      )
      expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
    }
  )

  it('restores the captured selection, toggles the inspector and closes the menu with its shortcut', async () => {
    const selection = setup()
    fireEvent.contextMenu(screen.getByText('b'))
    const menu = await screen.findByRole('menu')
    act(() => selection.getState().select('c'))
    fireEvent.keyDown(menu, { key: 'i', metaKey: true })
    expect(useDownloadsView.getState().inspectorVisible).toBe(true)
    expect(selection.getState().committedSelectedIds).toEqual(
      new Set(['a', 'b'])
    )
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    )
    fireEvent.keyDown(screen.getByTestId('context-list'), {
      key: 'i',
      metaKey: true,
    })
    expect(useDownloadsView.getState().inspectorVisible).toBe(false)
  })

  it.each(['darwin', 'win32'] as const)(
    'opens the existing removal confirmation, with files kept by default, on %s',
    async (platform) => {
      vi.mocked(transport).platform = platform
      const selection = setup()
      fireEvent.keyDown(screen.getByTestId('context-list'), {
        key: platform === 'darwin' ? 'Backspace' : 'Delete',
        metaKey: platform === 'darwin',
      })
      expect(await screen.findByRole('dialog')).toBeInTheDocument()
      expect(transport.invoke).not.toHaveBeenCalled()
      act(() => selection.getState().select('c'))
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      await waitFor(() =>
        expect(transport.invoke).toHaveBeenCalledWith(Commands.RemoveTasks, {
          taskIds: ['a', 'b'],
          deleteWithFiles: false,
        })
      )
    }
  )

  it('preserves text editing, IME input, extra modifiers and held keys', () => {
    const selection = setup()
    const list = screen.getByTestId('context-list')
    const input = document.createElement('input')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const child = document.createElement('span')
    editable.append(child)
    list.append(input, editable)
    for (const target of [input, child]) {
      fireEvent.keyDown(target, { key: 'i', metaKey: true })
      fireEvent.keyDown(target, { key: 'Backspace', metaKey: true })
      fireEvent.copy(target)
    }
    fireEvent.keyDown(list, { key: 'i', metaKey: true, isComposing: true })
    fireEvent.keyDown(list, { key: 'i', metaKey: true, shiftKey: true })
    fireEvent.keyDown(list, { key: 'i', metaKey: true, repeat: true })
    fireEvent.keyDown(list, { key: 'Backspace' })
    fireEvent.keyDown(list, {
      key: 'Backspace',
      metaKey: true,
      shiftKey: true,
      altKey: true,
    })
    expect(useDownloadsView.getState().inspectorVisible).toBe(false)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    expect(selection.getState().committedSelectedIds).toEqual(
      new Set(['a', 'b'])
    )
  })

  it('copies the captured batch through a native copy event while the menu is open', async () => {
    const selection = setup(
      true,
      tasks.map((task) => ({
        ...task,
        uris: [`https://example.test/${task.id}`],
      }))
    )
    fireEvent.contextMenu(screen.getByText('b'))
    const item = await screen.findByRole('menuitem', { name: 'Copy URLs' })
    act(() => selection.getState().select('c'))
    fireEvent.copy(item)
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'https://example.test/a\nhttps://example.test/b'
      )
    )
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    )
  })

  it('supports the same keyboard actions in the More menu', async () => {
    setup(
      false,
      tasks.map((task) => ({
        ...task,
        uris: [`https://example.test/${task.id}`],
      }))
    )
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    const item = await screen.findByRole('menuitem', { name: 'Copy URLs' })
    fireEvent.keyDown(item, { key: 'c', metaKey: true })
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'https://example.test/a\nhttps://example.test/b'
      )
    )
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    )
  })

  it('checks file status for single and multi-selected completed tasks via context menu', async () => {
    const items = [
      makeDownloadTask({
        id: 'done-1',
        name: 'done-1',
        status: TaskStatus.Completed,
        finalPath: '/downloads/done-1.bin',
      }),
      makeDownloadTask({
        id: 'done-2',
        name: 'done-2',
        status: TaskStatus.Completed,
        finalPath: '/downloads/done-2.bin',
      }),
      makeDownloadTask({
        id: 'active-1',
        name: 'active-1',
        status: TaskStatus.Downloading,
        finalPath: '/downloads/active-1.bin',
      }),
    ]
    const selection = setup(true, items)
    vi.mocked(transport.invoke).mockImplementation(async (channel, payload) => {
      if (channel === Queries.CheckTaskFileExists) {
        return { exists: (payload as { taskId: string }).taskId !== 'done-2' }
      }
      return { failed: [] }
    })

    // Multi-select done-1 + done-2 (setup selects items[0] and items[1]).
    fireEvent.contextMenu(screen.getByText('done-1'))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Check file status' })
    )
    await waitFor(() =>
      expect(
        useTaskOutputMissingStore.getState().missingOutputs.get('done-2')
      ).toBe('/downloads/done-2.bin')
    )
    expect(transport.invoke).toHaveBeenCalledWith(Queries.CheckTaskFileExists, {
      taskId: 'done-1',
    })
    expect(transport.invoke).toHaveBeenCalledWith(Queries.CheckTaskFileExists, {
      taskId: 'done-2',
    })

    // Single non-completed task does not show Check file status.
    act(() => selection.getState().select('active-1'))
    fireEvent.contextMenu(screen.getByText('active-1'))
    await screen.findByRole('menu')
    expect(
      screen.queryByRole('menuitem', { name: 'Check file status' })
    ).not.toBeInTheDocument()
  })

  it('offers Check all completed files in the More menu and switches to Cancel while running', async () => {
    let resolveCheck: ((value: { exists: boolean }) => void) | undefined
    const items = [
      makeDownloadTask({
        id: 'done-1',
        name: 'done-1',
        status: TaskStatus.Completed,
        finalPath: '/downloads/done-1.bin',
      }),
      makeDownloadTask({
        id: 'done-2',
        name: 'done-2',
        status: TaskStatus.Completed,
        finalPath: '/downloads/done-2.bin',
      }),
    ]
    setup(false, items)
    vi.mocked(transport.invoke).mockImplementation(
      (channel) =>
        new Promise((resolve) => {
          if (channel === Queries.CheckTaskFileExists) {
            resolveCheck = resolve as (value: { exists: boolean }) => void
          } else {
            resolve({ failed: [] })
          }
        })
    )

    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Check all completed files' })
    )
    await waitFor(() =>
      expect(useTaskOutputMissingStore.getState().checking).toBe(true)
    )

    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Cancel file check' })
    )
    resolveCheck?.({ exists: true })
  })
})
