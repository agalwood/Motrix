export interface SettingsCardDialogProps {
  open: boolean
  onClose: () => void
  labelKey: string
  focusMedia?: boolean
  focusFfmpeg?: boolean
  descKey: string
}
