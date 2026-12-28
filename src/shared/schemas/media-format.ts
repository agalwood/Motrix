import { z } from 'zod'

export const MAX_MEDIA_FORMATS = 256
export const mediaFormatKeySchema = z.string().regex(/^[a-f0-9]{64}$/)
const codec = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)

/** Public metadata only. The host re-extracts transport URLs and headers at submission. */
export const mediaFormatSchema = z.strictObject({
  key: mediaFormatKeySchema,
  kind: z.enum(['video', 'audio']),
  // Only multi-item pages need a per-row label. Never expose a media URL.
  entry: z
    .strictObject({
      index: z.int().positive(),
      title: z.string().max(160),
    })
    .optional(),
  requiresFfmpeg: z.literal(true).optional(),
  videoOnly: z.literal(true).optional(),
  ext: z.string().regex(/^[a-z0-9]{1,16}$/),
  height: z.int().positive().max(16384).optional(),
  fps: z.number().positive().max(1000).optional(),
  videoCodec: codec.optional(),
  audioCodec: codec.optional(),
  size: z.int().positive().optional(),
  approximate: z.boolean().optional(),
  language: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
    .optional(),
  /** Kilobits per second, as reported by yt-dlp. */
  bitrate: z.number().positive().optional(),
})
export type MediaFormat = z.infer<typeof mediaFormatSchema>
