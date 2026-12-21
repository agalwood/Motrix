import { Commands } from '@shared/protocol/commands'
import {
  type mediaPreviewActionSchema,
  type mediaSelectionActionSchema,
  mediaWaitingItemSchema,
} from '@shared/schemas/media-selection'
import type { z } from 'zod'
import { transport } from './transport'

export async function mediaSelection(
  action: z.input<typeof mediaSelectionActionSchema>
) {
  return mediaWaitingItemSchema
    .array()
    .parse(await transport.invoke(Commands.MediaSelection, action))
}

export function mediaPreview(action: z.input<typeof mediaPreviewActionSchema>) {
  return transport.invoke(Commands.MediaPreview, action)
}
