import { z } from 'zod'

/** Installation state owned by the desktop shell and shared across settings windows. */
export const ytdlpInstallStatusSchema = z
  .object({
    supported: z.boolean(),
    phase: z.enum([
      'idle',
      'downloading',
      'verifying',
      'installing',
      'installed',
      'failed',
      'cancelled',
    ]),
    bytesReceived: z.number().int().nonnegative(),
    bytesTotal: z.number().int().nonnegative(),
    error: z
      .enum([
        'unsupported',
        'download',
        'python-unavailable',
        'verification',
        'install',
      ])
      .nullable(),
  })
  .strict()

export type YtdlpInstallStatus = z.infer<typeof ytdlpInstallStatusSchema>
