import { z } from 'zod'

export const openTaskFilePayloadSchema = z.object({
  taskId: z.string().trim().min(1),
  preview: z.boolean().optional(),
})

/** Result returned by the desktop RevealInFolder command. */
export const revealInFolderResultSchema = z.object({
  targetExists: z.boolean(),
})

export type RevealInFolderResult = z.infer<typeof revealInFolderResultSchema>
