import { z } from 'zod'
import { mediaSourceIdSchema, taskCreateRequestSchema } from './add-task'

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
  heights: z.array(z.number().int().positive()),
  subtitles: z.array(subtitleTrackSchema),
  defaultAvailable: z.boolean().optional(),
  defaultHeight: z.number().int().positive().nullable(),
  sources: z
    .array(
      z.object({
        id: mediaSourceIdSchema,
        label: z.string().min(1).max(160),
        height: z.number().int().min(1).max(16384).optional(),
      })
    )
    .max(64)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length
    )
    .optional(),
  defaultSourceId: mediaSourceIdSchema.optional(),
})
export type MediaCatalog = z.infer<typeof mediaCatalogSchema>
export const pluginMediaPreviewResultSchema = mediaCatalogSchema
  .omit({ cover: true })
  .extend({
    title: z.string().min(1).max(1024),
    heights: z.array(z.number().int().min(1).max(16384)).max(32),
    subtitles: z.array(subtitleTrackSchema).max(0),
    thumbnailUrl: z.string().max(8192).optional(),
  })
  .refine(
    (value) =>
      value.defaultHeight === null ||
      value.heights.includes(value.defaultHeight)
  )
  .refine(
    (value) =>
      value.defaultSourceId === undefined ||
      value.sources?.some((source) => source.id === value.defaultSourceId)
  )
export const mediaChoiceSchema = z
  .object({
    height: z.number().int().min(1).max(16384).nullable(),
    sourceId: mediaSourceIdSchema.optional(),
    subtitles: z.array(z.string().max(60)).max(1000),
  })
  .refine((value) => value.sourceId === undefined || value.height === null)
export type MediaChoice = z.infer<typeof mediaChoiceSchema>
export const mediaPreviewActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('supports'),
    urls: z.array(z.string().min(1).max(16384)).max(1000),
    proxy: z.string().max(2048).optional(),
  }),
  z.object({
    action: z.literal('inspect'),
    id: z.uuid(),
    url: z.string().min(1).max(16384),
    proxy: z.string().max(2048).optional(),
    explicit: z.boolean(),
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
