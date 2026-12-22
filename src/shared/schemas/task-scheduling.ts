import { z } from 'zod'

/** Ephemeral membership from the engine. Never used to restore tasks. */
export const taskSchedulingSchema = z.object({
  pool: z.enum(['download', 'check', 'seed', 'synthesis']),
  waiting: z.boolean(),
  paused: z.boolean(),
  checkedPieces: z.number().int().nonnegative().optional(),
  totalPieces: z.number().int().positive().optional(),
})

export type TaskScheduling = z.infer<typeof taskSchedulingSchema>
