import { z } from 'zod'
import { settingsInputObject } from './settings-input'

export const ytdlpMaxHeightSchema = z.literal([2160, 1080, 720]).nullable()
export type YtdlpMaxHeight = z.infer<typeof ytdlpMaxHeightSchema>

export const mediaSettingsSchema = z.object({
  ffmpegBinaryPath: z.string().catch(''),
  ffmpegStagingMB: z.number().int().min(256).max(65536).catch(4096),
  ffmpegOpTimeoutSec: z.number().int().min(60).max(3600).catch(1800),
  // The master switch stays opt-in. Existing users who enabled yt-dlp
  // retain automatic detection of known playback URLs in New Task.
  ytdlpEnabled: z.boolean().catch(false),
  autoDetectMediaLinks: z.boolean().catch(true),
  selectBeforeDownload: z.boolean().catch(false),
  autoDownloadAfterSelectionTimeout: z.boolean().catch(false),
  // An empty path uses PATH / MOTRIX_YT_DLP_PATH.
  ytdlpBinaryPath: z.string().catch(''),
  // yt-dlp `-f` selector. Empty means "best video + best audio", degrading to
  // a single progressive stream when no mux pipeline is available.
  ytdlpFormat: z.string().catch(''),
  ytdlpMaxHeight: ytdlpMaxHeightSchema.catch(null),
})

// Old snapshots may omit these media selection preferences.
export type MediaSettings = Omit<
  z.infer<typeof mediaSettingsSchema>,
  | 'autoDetectMediaLinks'
  | 'selectBeforeDownload'
  | 'autoDownloadAfterSelectionTimeout'
> & {
  autoDetectMediaLinks?: boolean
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
