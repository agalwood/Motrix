import { z } from 'zod'
import { settingsInputObject } from './settings-input'

export const ytdlpMaxHeightSchema = z.literal([2160, 1080, 720]).nullable()
export type YtdlpMaxHeight = z.infer<typeof ytdlpMaxHeightSchema>

export const mediaSettingsSchema = z.object({
  ffmpegBinaryPath: z.string().catch(''),
  ffmpegStagingMB: z.number().int().min(256).max(65536).catch(4096),
  ffmpegOpTimeoutSec: z.number().int().min(60).max(3600).catch(1800),
  // yt-dlp turns media-site URLs (YouTube, Vimeo, bilibili, …) into real
  // stream URLs. Empty path means auto-detect from PATH / MOTRIX_YT_DLP_PATH.
  // Opt-in: disabled when the field is missing or invalid, so settings that
  // predate it never enable external extraction without an explicit choice.
  selectBeforeDownload: z.boolean().catch(false),
  autoDownloadAfterSelectionTimeout: z.boolean().catch(false),
  ytdlpEnabled: z.boolean().catch(false),
  ytdlpBinaryPath: z.string().catch(''),
  // yt-dlp `-f` selector. Empty means "best video + best audio", degrading to
  // a single progressive stream when no mux pipeline is available.
  ytdlpFormat: z.string().catch(''),
  ytdlpMaxHeight: ytdlpMaxHeightSchema.catch(null),
})

// 兼容旧版快照，保留两个新增媒体选择字段的可选性
export type MediaSettings = Omit<
  z.infer<typeof mediaSettingsSchema>,
  'selectBeforeDownload' | 'autoDownloadAfterSelectionTimeout'
> & {
  selectBeforeDownload?: boolean
  autoDownloadAfterSelectionTimeout?: boolean
}

export const DEFAULT_MEDIA_SETTINGS = mediaSettingsSchema.parse({})

export const mediaSettingsInputSchema = settingsInputObject(
  mediaSettingsSchema
).extend({
  ffmpegBinaryPath: mediaSettingsSchema.shape.ffmpegBinaryPath
    .removeCatch()
    .refine((value) => !value.includes('\0')),
  ytdlpBinaryPath: mediaSettingsSchema.shape.ytdlpBinaryPath
    .removeCatch()
    .refine((value) => !value.includes('\0')),
  ytdlpFormat: mediaSettingsSchema.shape.ytdlpFormat
    .removeCatch()
    .refine((value) => !value.includes('\0')),
})
