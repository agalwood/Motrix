import { z } from 'zod'

const scheduler = z.enum(['rarest', 'sequential'])
const diskTier = z.enum(['auto', 'throughput', 'ssd', 'hdd'])
const index = z.number().int().nonnegative()
const priority = z.number().int().min(-1).max(7)

export const btTransferTargetSchema = z.object({
  taskId: z.string().min(1),
  engineTaskId: z.string().min(1),
})

export const btTransferChangeSchema = btTransferTargetSchema.extend({
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('scheduler'), scheduler }),
    z.object({ kind: z.literal('disk'), diskTier }),
    z.object({
      kind: z.literal('priority'),
      indices: z
        .array(index)
        .min(1)
        .refine((ids) => new Set(ids).size === ids.length),
      priority,
    }),
  ]),
})

/** Only positive overrides need replay. The selected file set owns skips. */
export const btTransferPolicySchema = z.object({
  scheduler: scheduler.optional(),
  diskTier: diskTier.optional(),
  priorities: z
    .array(z.tuple([index, z.number().int().min(1).max(7)]))
    .optional(),
})

export type BtTransferPolicy = z.infer<typeof btTransferPolicySchema>
export type BtTransferChange = z.infer<typeof btTransferChangeSchema>['change']
export interface BtTransferSettings {
  scheduler: z.infer<typeof scheduler> | 'streaming'
  diskTier: z.infer<typeof diskTier>
  canResetDisk: boolean
}
