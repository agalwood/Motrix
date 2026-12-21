import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import '@renderer/lib/i18n'
import { transport } from '@renderer/lib/transport'
import { ADD_TASK_COLLAPSED_HEIGHT } from '@shared/constants/add-task'
import { Events } from '@shared/protocol/events'
import type { AddTaskFormValues } from '@shared/schemas/add-task'
import { holdExitAnimation } from '@test-utils/hold-exit-animation'
import { useState } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { AddTaskDialogHost } from './add-task-dialog-host'
import { useAddTaskDialogStore } from './use-add-task-dialog-store'

vi.mock('@renderer/lib/transport', () => ({
  transport: { invoke: vi.fn(), on: vi.fn(), off: vi.fn() },
}))

vi.mock('@renderer/hooks/use-task-list', () => ({
  useTaskList: () => ({ tasks: [] }),
  getTaskListSnapshot: () => ({ tasks: [] }),
  invalidateTaskList: vi.fn(),
}))

// Stub AddTaskForm so tests can drive onSubmitSuccess / onCancel directly
// without filling the actual form. The host's contract with the form is
// just those two callbacks plus defaultValues — keeping the stub narrow
// means changes to AddTaskForm internals don't break host tests.
// `submitSuccessRef` exposes the latest onSubmitSuccess so tests can
// simulate the in-flight CreateTask resolving AFTER the user cancelled
// the dialog (the cancelled-submit race the guard in onSubmitSuccess
// protects against).
const submitSuccessRef: {
  current: ((gid: string) => void) | undefined
} = { current: undefined }

vi.mock('@renderer/components/add-task/add-task-form', () => ({
  AddTaskForm: ({
    onSubmitSuccess,
    onCancel,
    onAdvancedOpenChange: _onAdvancedOpenChange,
    presentation,
    defaultValues,
    onDraftStateChange,
  }: {
    onSubmitSuccess?: (gid: string) => void
    onCancel: () => void
    onAdvancedOpenChange?: (expanded: boolean) => void
    presentation?: 'dialog' | 'window'
    defaultValues?: Partial<AddTaskFormValues>
    onDraftStateChange?: (dirty: boolean, busy: boolean) => void
  }) => {
    // Like react-hook-form, defaults are read on mount, not on every render.
    const [initialValues] = useState(defaultValues)
    submitSuccessRef.current = onSubmitSuccess
    return (
      <div data-testid="add-task-form-stub" data-presentation={presentation}>
        <span data-testid="initial-values">
          {JSON.stringify(initialValues)}
        </span>
        <button type="button" onClick={() => onSubmitSuccess?.('gid-1')}>
          stub-submit
        </button>
        <button type="button" onClick={() => onDraftStateChange?.(true, false)}>
          stub-edit
        </button>
        <button type="button" onClick={() => onDraftStateChange?.(true, true)}>
          stub-busy
        </button>
        <button type="button" onClick={onCancel}>
          stub-cancel
        </button>
      </div>
    )
  },
}))

// Mirror production: AppLayout mounts <AddTaskDialogHost /> once ABOVE
// the route Outlet. Route changes swap the route element but never
// unmount the dialog host. Mounting the host outside <Routes> here
// exercises the same lifecycle (no spurious unmount/remount cleanup).
function renderWithRouter() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <AddTaskDialogHost />
      <Routes>
        <Route path="/" element={null} />
        <Route
          path="/downloads/all"
          element={<div data-testid="downloads-route" />}
        />
      </Routes>
    </MemoryRouter>
  )
}

describe('AddTaskDialogHost', () => {
  it('keeps the current form mounted throughout exit after invalidating its store session', async () => {
    useAddTaskDialogStore.getState().openWith({ tab: 'torrent' })
    renderWithRouter()
    const dialog = screen.getByRole('dialog')
    const form = screen.getByTestId('add-task-form-stub')
    const defaults = screen.getByTestId('initial-values').textContent
    const revision = useAddTaskDialogStore.getState().revision
    const finish = holdExitAnimation(dialog)
    act(() => useAddTaskDialogStore.getState().close())
    expect(useAddTaskDialogStore.getState().revision).toBeGreaterThan(revision)
    expect(useAddTaskDialogStore.getState().prefill).toBeUndefined()
    expect(dialog).toContainElement(form)
    expect(screen.getByTestId('initial-values').textContent).toBe(defaults)
    await finish()
  })
  it('preserves edited drafts until discard is confirmed', () => {
    useAddTaskDialogStore.getState().openWith({ tab: 'links' })
    renderWithRouter()
    fireEvent.click(screen.getByText('stub-edit'))
    fireEvent.click(screen.getByText('stub-cancel'))
    expect(useAddTaskDialogStore.getState().open).toBe(true)
    expect(
      screen.getByRole('dialog', { name: 'Discard this task draft?' })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(useAddTaskDialogStore.getState().open).toBe(false)
  })
  it('keeps an in-flight form open and rejects replacement requests', () => {
    useAddTaskDialogStore.getState().openWith({ tab: 'links', urls: 'draft' })
    renderWithRouter()
    fireEvent.click(screen.getByText('stub-busy'))
    fireEvent.click(screen.getByText('stub-cancel'))
    act(() => useAddTaskDialogStore.getState().openWith({ tab: 'torrent' }))
    expect(useAddTaskDialogStore.getState().prefill?.tab).toBe('links')
    expect(useAddTaskDialogStore.getState().open).toBe(true)
    expect(
      screen.queryByRole('dialog', { name: 'Discard this task draft?' })
    ).toBeNull()
  })
  it('closes only the matching picker when the background service accepts it', () => {
    useAddTaskDialogStore
      .getState()
      .openWith({ tab: 'torrent', existingTaskId: 'ready-1' })
    renderWithRouter()
    const listener = vi
      .mocked(transport.on)
      .mock.calls.find(
        ([channel]) => channel === Events.MagnetFileSelectionSettled
      )?.[1]
    expect(listener).toBeDefined()
    act(() => listener?.({ taskId: 'ready-2', downloadTaskId: 'ready-2' }))
    expect(useAddTaskDialogStore.getState().open).toBe(true)
    act(() => listener?.({ taskId: 'ready-1', downloadTaskId: 'ready-1' }))
    expect(useAddTaskDialogStore.getState().open).toBe(false)
  })

  it('preserves the current draft when another open request arrives', () => {
    useAddTaskDialogStore
      .getState()
      .openWith({ tab: 'links', urls: 'https://example.com/a' })
    renderWithRouter()
    act(() => {
      useAddTaskDialogStore
        .getState()
        .openWith({ tab: 'torrent', existingTaskId: 'ready-2' })
    })
    expect(screen.getByTestId('initial-values')).not.toHaveTextContent(
      'ready-2'
    )
    expect(screen.getByTestId('initial-values')).toHaveTextContent(
      'https://example.com/a'
    )
  })

  it('does not let an old submission close a replacement file selection', () => {
    useAddTaskDialogStore.getState().openWith({ tab: 'links' })
    renderWithRouter()
    const oldSubmission = submitSuccessRef.current
    act(() => useAddTaskDialogStore.getState().close())
    act(() => {
      useAddTaskDialogStore
        .getState()
        .openWith({ tab: 'torrent', existingTaskId: 'ready-2' })
    })
    act(() => oldSubmission?.('old-task'))
    expect(useAddTaskDialogStore.getState()).toMatchObject({
      open: true,
      prefill: { existingTaskId: 'ready-2' },
    })
    expect(screen.queryByTestId('downloads-route')).toBeNull()
  })

  afterEach(() => vi.unstubAllGlobals())

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    useAddTaskDialogStore.setState({ open: false, prefill: undefined })
    vi.mocked(transport.on).mockClear()
    vi.mocked(transport.off).mockClear()
    vi.mocked(transport.invoke).mockResolvedValue({
      app: { defaultSaveDir: '/downloads' },
    })
    submitSuccessRef.current = undefined
  })

  it('does not render dialog content when store is closed', () => {
    renderWithRouter()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders dialog content when store is open', () => {
    useAddTaskDialogStore.setState({ open: true, prefill: undefined })
    renderWithRouter()
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass(
      'gap-0',
      'overflow-hidden',
      'p-0',
      'transition-[height]',
      'duration-200',
      'ease-out',
      'motion-reduce:transition-none'
    )
    expect(dialog.style.maxWidth).toBe('640px')
    expect(dialog.style.height).toBe(`${ADD_TASK_COLLAPSED_HEIGHT}px`)
    expect(dialog.style.maxHeight).toContain('760px')
    expect(dialog.style.maxHeight).toContain('100vh')
    expect(screen.getByTestId('add-task-form-stub')).toHaveAttribute(
      'data-presentation',
      'dialog'
    )
    expect(screen.getByRole('heading', { name: 'New Task' })).toHaveClass(
      'pt-[14px]'
    )
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close).toHaveClass('top-3.5', 'end-3.5', 'size-7')
    expect(close.querySelector('[data-caption-icon="close"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass(
      'transition-opacity',
      'duration-150',
      'data-open:animate-none',
      'data-closed:animate-none',
      'data-starting-style:opacity-0',
      'data-ending-style:opacity-0'
    )
  })

  it('navigates to the stable task and closes on submit success', () => {
    useAddTaskDialogStore.setState({ open: true, prefill: undefined })
    renderWithRouter()
    expect(screen.queryByTestId('downloads-route')).toBeNull()

    fireEvent.click(screen.getByText('stub-submit'))

    expect(useAddTaskDialogStore.getState().open).toBe(false)
    expect(screen.getByTestId('downloads-route')).toBeInTheDocument()
  })

  it('cancel only closes dialog without navigation', () => {
    useAddTaskDialogStore.setState({ open: true, prefill: undefined })
    renderWithRouter()

    fireEvent.click(screen.getByText('stub-cancel'))

    expect(useAddTaskDialogStore.getState().open).toBe(false)
    expect(screen.queryByTestId('downloads-route')).toBeNull()
  })

  it('does not navigate when dialog was closed before submit resolves', () => {
    // Cancelled-submit race: user clicks Submit (form starts in-flight
    // CreateTask), then closes the dialog (Esc / outside-click) before
    // the IPC resolves. When the resolved callback finally fires, the
    // guard in onSubmitSuccess must skip navigate.
    useAddTaskDialogStore.setState({ open: true, prefill: undefined })
    renderWithRouter()
    const onSubmitSuccess = submitSuccessRef.current
    expect(onSubmitSuccess).toBeDefined()

    // Simulate the user cancelling mid-submit.
    act(() => {
      useAddTaskDialogStore.setState({ open: false })
    })

    // Simulate CreateTask resolving after the cancel.
    act(() => {
      onSubmitSuccess?.('gid-1')
    })

    expect(screen.queryByTestId('downloads-route')).toBeNull()
  })

  it('opens with torrent prefill when magnet metadata selection is forwarded', () => {
    renderWithRouter()
    const onMagnet = vi
      .mocked(transport.on)
      .mock.calls.find(
        ([channel]) => channel === Events.MagnetFileSelection
      )?.[1]
    expect(onMagnet).toBeInstanceOf(Function)

    act(() => {
      onMagnet?.({
        taskId: 'm-pending-123',
        magnetUri: 'magnet:?xt=urn:btih:abc',
        torrentBase64: 'dG9ycmVudA==',
        saveDir: '/downloads',
        meta: {
          name: 'demo',
          infoHash: 'a'.repeat(40),
          totalSize: 1,
          comment: null,
          isPrivate: false,
          files: [
            {
              index: 0,
              path: '/downloads/demo/file.txt',
              size: 1,
              extension: '.txt',
            },
          ],
        },
      })
    })

    expect(useAddTaskDialogStore.getState()).toMatchObject({
      open: true,
      prefill: {
        tab: 'torrent',
        source: 'magnet',
        magnetUri: 'magnet:?xt=urn:btih:abc',
        base64: 'dG9ycmVudA==',
        selectedFiles: [0],
        saveDir: '/downloads',
        // Plan B: existingTaskId threaded so CreateTask handler can
        // swap the magnet_metadata_resolution instance in place.
        existingTaskId: 'm-pending-123',
      },
    })
  })
})
