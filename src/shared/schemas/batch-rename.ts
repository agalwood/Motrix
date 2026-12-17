import { z } from 'zod'
import { MAX_DOWNLOAD_INPUT_LINES } from './download-source'

export const batchRenameInputSchema = z.object({
  rule: z.string().trim().min(1).max(512),
  count: z.number().int().min(2).max(MAX_DOWNLOAD_INPUT_LINES),
})

export const batchRenameNamesSchema = z.object({
  names: z
    .array(z.string().min(1).max(240))
    .min(2)
    .max(MAX_DOWNLOAD_INPUT_LINES),
})

export const batchRenameResultSchema = z.union([
  batchRenameNamesSchema,
  z.object({ error: z.enum(['invalid', 'unavailable']) }),
])
export type BatchRenameResult = z.infer<typeof batchRenameResultSchema>
