import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Form } from '@renderer/components/ui/form'
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
  ScrollBar,
} from '@renderer/components/ui/scroll-area'
import type { BaseSyntheticEvent, ReactNode, RefObject } from 'react'
import type { FieldValues, UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { SettingsLoadStatus, type useSettingsLoad } from './use-settings-load'

export interface SettingsDialogShellProps<Values extends FieldValues> {
  open: boolean
  onClose: () => void
  title: ReactNode
  description: ReactNode
  form: UseFormReturn<Values>
  load?: ReturnType<typeof useSettingsLoad>
  onSubmit: (event?: BaseSyntheticEvent) => void | Promise<void>
  /** 除提交中以外额外阻止关闭/禁用的繁忙状态（如正在打开系统目录选择器） */
  busy?: boolean
  /** 表单字段整体的禁用状态，默认取 !load.ready || isSubmitting */
  disabled?: boolean
  /** 保存按钮禁用状态，默认取 disabled || isSubmitting */
  saveDisabled?: boolean
  /** 弹窗提交按钮点击逻辑，默认调用 onSubmit */
  onSaveClick?: () => void
  /** 取消按钮文案，默认使用 common.cancel */
  cancelLabel?: ReactNode
  /** 保存按钮文案，默认使用 common.save */
  saveLabel?: ReactNode
  contentClassName?: string
  scrollContentClassName?: string
  fieldsetClassName?: string
  viewportRef?: RefObject<HTMLDivElement | null>
  /** 渲染在 <Form> 之前、加载状态之后的内容 */
  beforeForm?: ReactNode
  /** 渲染在 </Form> 之后、滚动容器内部的内容 */
  afterForm?: ReactNode
  /** 渲染在底部按钮栏左侧的额外提示或操作 */
  footerStart?: ReactNode
  children: ReactNode
}

/** 统一设置弹窗外壳：托管关闭防误触、滚动容器、加载状态、表单禁用与底部操作栏。 */
export function SettingsDialogShell<Values extends FieldValues>({
  open,
  onClose,
  title,
  description,
  form,
  load,
  onSubmit,
  busy = false,
  disabled,
  saveDisabled,
  onSaveClick,
  cancelLabel,
  saveLabel,
  contentClassName = 'flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-[700px]',
  scrollContentClassName = 'px-6 py-4',
  fieldsetClassName = 'min-w-0 space-y-4',
  viewportRef,
  beforeForm,
  afterForm,
  footerStart,
  children,
}: SettingsDialogShellProps<Values>) {
  const { t } = useTranslation()
  const isSubmitting = form.formState.isSubmitting
  const isBusy = busy || isSubmitting
  const isDisabled = disabled ?? (!(load?.ready ?? true) || isSubmitting)
  const isSaveDisabled = saveDisabled ?? (isDisabled || isSubmitting)

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen) {
          if (isBusy) details.cancel()
          else onClose()
        }
      }}
    >
      <DialogContent className={contentClassName} initialFocus={false}>
        <DialogHeader className="shrink-0 px-6 pt-6">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <ScrollArea className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ScrollAreaViewport
            ref={viewportRef}
            tabIndex={-1}
            className="min-h-0 flex-1 overscroll-contain"
          >
            <ScrollAreaContent
              className={scrollContentClassName}
              style={{ minWidth: '100%' }}
            >
              {load && <SettingsLoadStatus {...load} />}
              {beforeForm}
              <Form {...form}>
                <form noValidate onSubmit={onSubmit}>
                  <fieldset
                    inert={isDisabled}
                    disabled={isDisabled}
                    className={fieldsetClassName}
                  >
                    {children}
                  </fieldset>
                </form>
              </Form>
              {afterForm}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar />
        </ScrollArea>

        <DialogFooter className="shrink-0 border-t border-border px-6 py-4">
          {form.formState.errors.root?.save && (
            <p role="alert" className="me-auto text-xs text-destructive">
              {form.formState.errors.root.save.message}
            </p>
          )}
          {footerStart}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isBusy}
            onClick={onClose}
          >
            {cancelLabel ?? t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onSaveClick ?? (() => void onSubmit())}
            disabled={isSaveDisabled}
          >
            {saveLabel ?? t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
