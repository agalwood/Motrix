import { useCallback, useLayoutEffect, useRef, useState } from 'react'

interface AdaptiveDialogHeightOptions {
  collapsedHeight: number
  maxHeight: number
  open: boolean
  viewportPadding?: number
}

interface ClampDialogHeightOptions {
  collapsedHeight: number
  maxHeight: number
  naturalHeight: number
  viewportHeight: number
  viewportPadding: number
}

export function clampDialogHeight({
  collapsedHeight,
  maxHeight,
  naturalHeight,
  viewportHeight,
  viewportPadding,
}: ClampDialogHeightOptions): number {
  const availableHeight = Math.max(0, viewportHeight - viewportPadding)
  const upperBound = Math.min(maxHeight, availableHeight)
  const lowerBound = Math.min(collapsedHeight, upperBound)
  return Math.max(lowerBound, Math.min(upperBound, Math.floor(naturalHeight)))
}

export function useAdaptiveDialogHeight(
  dialog: HTMLElement | null,
  {
    collapsedHeight,
    maxHeight,
    open,
    viewportPadding = 32,
  }: AdaptiveDialogHeightOptions
): {
  height: number
  resetHeight: () => void
  scheduleMeasurement: () => void
} {
  const [height, setHeight] = useState(collapsedHeight)
  const frameRef = useRef(0)

  const measure = useCallback(() => {
    if (!dialog) return

    const header = dialog.querySelector<HTMLElement>(
      '[data-slot="dialog-header"]'
    )
    const content = dialog.querySelector<HTMLElement>('[data-adaptive-content]')
    const footer = dialog.querySelector<HTMLElement>(
      '[data-slot="add-task-form-footer"]'
    )
    if (!header || !content || !footer) return

    const naturalHeight =
      header.getBoundingClientRect().height +
      content.scrollHeight +
      footer.getBoundingClientRect().height
    const nextHeight = clampDialogHeight({
      collapsedHeight,
      maxHeight,
      naturalHeight,
      viewportHeight: window.innerHeight,
      viewportPadding,
    })
    setHeight((current) => (current === nextHeight ? current : nextHeight))
  }, [collapsedHeight, dialog, maxHeight, viewportPadding])

  const scheduleMeasurement = useCallback(() => {
    cancelAnimationFrame(frameRef.current)
    frameRef.current = requestAnimationFrame(measure)
  }, [measure])

  const resetHeight = useCallback(() => {
    cancelAnimationFrame(frameRef.current)
    setHeight(collapsedHeight)
  }, [collapsedHeight])

  useLayoutEffect(() => {
    if (!open) return
    setHeight(collapsedHeight)

    if (!dialog) return

    const resizeObserver = new ResizeObserver(scheduleMeasurement)
    let observed: HTMLElement | null = null
    const observeContent = () => {
      const content = dialog.querySelector<HTMLElement>(
        '[data-adaptive-content]'
      )
      if (content !== observed) {
        resizeObserver.disconnect()
        if (content) resizeObserver.observe(content)
        observed = content
      }
      scheduleMeasurement()
    }
    observeContent()
    const mutationObserver = new MutationObserver(observeContent)
    mutationObserver.observe(dialog, {
      attributes: true,
      attributeFilter: ['aria-expanded', 'data-state', 'hidden'],
      childList: true,
      subtree: true,
    })
    window.addEventListener('resize', scheduleMeasurement)
    scheduleMeasurement()

    return () => {
      cancelAnimationFrame(frameRef.current)
      resizeObserver.disconnect()
      mutationObserver.disconnect()
      window.removeEventListener('resize', scheduleMeasurement)
    }
  }, [collapsedHeight, dialog, open, scheduleMeasurement])

  return { height, resetHeight, scheduleMeasurement }
}
