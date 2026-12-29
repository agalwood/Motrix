import { Commands } from '@shared/protocol/commands'
import {
  type MediaInspectionFailure,
  mediaCatalogSchema,
  mediaInspectionFailureSchema,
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

type Inspection = Extract<
  z.input<typeof mediaPreviewActionSchema>,
  { action: 'inspect' }
>
export async function inspectMediaPreview(
  input: Omit<Inspection, 'action' | 'includeFormats'>
) {
  const response = await mediaPreview({
    ...input,
    action: 'inspect',
    includeFormats: true,
  })
  const error = mediaInspectionFailureSchema.safeParse(response)
  if (error.success) return error.data
  const catalog = mediaCatalogSchema.parse(response)
  if (catalog.formats?.length === 0) {
    void mediaPreview({ action: 'cancel', id: input.id }).catch(() => {})
    return { failure: 'unsupported' as const }
  }
  return { catalog }
}

export const mediaInspectionMessages = {
  unsupported: 'mediaDownloads.unsupported',
  failed: 'mediaPicker.failed',
  incompatible: 'mediaDownloads.issues.incompatible',
  network: 'mediaDownloads.issues.network',
  timeout: 'mediaDownloads.issues.timeout',
  restricted: 'mediaDownloads.issues.restricted',
  rateLimited: 'mediaDownloads.issues.rateLimited',
  jsRuntime: 'mediaDownloads.issues.jsRuntime',
  drm: 'mediaDownloads.issues.drm',
  live: 'bridge.receiver.error.unsupportedLive',
  ffmpeg: 'settings.integration.media.ffmpegRequired',
  unavailable: 'mediaDownloads.unavailable',
  proxy: 'mediaDownloads.issues.proxy',
  missing: 'mediaPicker.installTool',
  disabled: 'mediaPicker.enableTool',
  unsupportedPage: 'mediaDownloads.issues.unsupportedPage',
} as const satisfies Record<MediaInspectionFailure, string>

export function mediaFailureMessage(reason?: string | null, web = false) {
  if (web && reason === 'missing') return 'mediaPicker.installServerTool'
  const code = mediaInspectionFailureSchema.shape.failure.safeParse(reason)
  return mediaInspectionMessages[code.success ? code.data : 'failed']
}
