import { z } from 'zod'

const headers = z
  .record(
    z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
    z
      .string()
      .max(8192)
      .refine((value) =>
        Array.from(value).every((character) => {
          const code = character.charCodeAt(0)
          return code >= 32 && code !== 127
        })
      )
  )
  .refine((value) => Object.keys(value).length <= 64)

const playlist = z.object({
  playlist: z
    .string()
    .min(7)
    .max(5 * 1024 * 1024),
  baseUrl: z.string().max(8192),
})

export const pluginHlsResultSchema = playlist.extend({
  kind: z.literal('hls'),
  audio: playlist.optional(),
  headers: headers.optional(),
  keyHeaders: headers.optional(),
  expiresAt: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  container: z.enum(['mp4', 'mkv', 'ts']).default('mp4'),
  title: z.string().max(1024).optional(),
})

export type PluginHlsResult = z.infer<typeof pluginHlsResultSchema>
