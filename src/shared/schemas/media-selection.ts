import { z } from 'zod'
import { taskCreateRequestSchema } from './add-task'
import {
  MAX_MEDIA_FORMATS,
  mediaFormatKeySchema,
  mediaFormatSchema,
} from './media-format'

// Only these reasons may cross the transport for a failed detailed preview.
// Extractor stderr can contain signed links, proxy credentials and local paths.
export const mediaInspectionFailureSchema = z.strictObject({
  failure: z.enum([
    'incompatible',
    'missing',
    'disabled',
    'proxy',
    'timeout',
    'network',
    'restricted',
    'rateLimited',
    'jsRuntime',
    'drm',
    'live',
    'ffmpeg',
    'unsupportedPage',
    'unsupported',
    'unavailable',
    'failed',
  ]),
})
export type MediaInspectionFailure = z.infer<
  typeof mediaInspectionFailureSchema
>['failure']

export const mediaLanguageSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
export const subtitleTrackSchema = z.object({
  key: z.string().max(60),
  language: mediaLanguageSchema,
  name: z.string().max(160),
  automatic: z.boolean(),
  ext: z.enum(['vtt', 'srt']),
})
export const mediaCatalogSchema = z.object({
  title: z.string(),
  duration: z.number().finite().nonnegative().optional(),
  cover: z
    .string()
    .max(350_000)
    .regex(/^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/)
    .optional(),
  formats: z.array(mediaFormatSchema).max(MAX_MEDIA_FORMATS).optional(),
  heights: z.array(z.number().int().positive()),
  subtitles: z.array(subtitleTrackSchema),
  defaultAvailable: z.boolean().optional(),
  defaultFormatKey: mediaFormatKeySchema.optional(),
  defaultHeight: z.number().int().positive().nullable(),
})
export type MediaCatalog = z.infer<typeof mediaCatalogSchema>
export const mediaChoiceSchema = z.object({
  formatKey: mediaFormatKeySchema.optional(),
  height: z.number().int().min(1).max(16384).nullable(),
  subtitles: z.array(z.string().max(60)).max(1000),
})
export type MediaChoice = z.infer<typeof mediaChoiceSchema>
export const mediaReopenSchema = z.object({
  url: z.string().min(1).max(16384),
  formatKey: mediaFormatKeySchema,
  subtitles: mediaChoiceSchema.shape.subtitles,
  saveDir: z.string().min(1),
  filename: z.string().optional(),
  proxy: z.string().optional(),
})
export type MediaReopen = z.infer<typeof mediaReopenSchema>

export const mediaPreviewActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reopen'), id: z.uuid() }),
  z.object({
    action: z.literal('inspect'),
    id: z.uuid(),
    url: z.string().min(1).max(16384),
    proxy: z.string().max(2048).optional(),
    explicit: z.boolean(),
    includeFormats: z.boolean().optional(),
  }),
  z.object({ action: z.enum(['cover', 'cancel']), id: z.uuid() }),
])
export const mediaSubmissionOptionSchema = z.object({
  previewId: z.uuid().optional(),
  choice: mediaChoiceSchema,
  mode: z.enum(['download', 'later', 'wait']),
})
export type MediaSubmissionOption = z.infer<typeof mediaSubmissionOptionSchema>
export const mediaSelectionActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), catalogId: z.uuid().optional() }),
  z.object({
    action: z.literal('prepare'),
    requests: z.array(taskCreateRequestSchema).min(1).max(1000),
    options: z.record(z.uuid(), mediaSubmissionOptionSchema).optional(),
  }),
  z.object({
    action: z.enum(['hold', 'discard', 'defaults', 'retry']),
    ids: z.array(z.uuid()).min(1).max(1000),
  }),
  z.object({
    action: z.literal('confirm'),
    id: z.uuid(),
    choice: mediaChoiceSchema,
  }),
])
export const mediaWaitingItemSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  catalog: mediaCatalogSchema.nullable(),
  deadline: z.number().nullable(),
  phase: z.enum(['inspecting', 'ready', 'starting', 'subtitles', 'failed']),
  reason: z.string().nullable(),
  title: z.string().optional(),
  choice: mediaChoiceSchema.nullable().optional(),
  taskId: z.string().nullable().optional(),
})
export type MediaWaitingItem = z.infer<typeof mediaWaitingItemSchema>
