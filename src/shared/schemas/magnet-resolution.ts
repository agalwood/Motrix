import { z } from 'zod'

const milliseconds = z.number().int().nonnegative().safe()

/** Engine-relative timings for one magnet attempt; no cross-process clock arithmetic. */
export const magnetResolutionSchema = z
  .object({
    state: z.enum(['queued', 'resolving', 'ready', 'paused', 'failed']),
    attemptId: z.string().regex(/^[a-f0-9]{16}$/),
    revision: z.number().int().nonnegative().safe(),
    elapsedMs: milliseconds,
    trackerRevision: milliseconds.nullish(),
    noSources: z.boolean().optional(),
    discovery: z
      .object({
        activePeers: milliseconds,
        dhtCandidates: milliseconds,
        responded: milliseconds,
        empty: milliseconds,
        failed: milliseconds,
      })
      .optional(),
    cache: z.enum(['memory', 'persistent']).nullable(),
    milestones: z.object({
      admittedMs: milliseconds.optional(),
      firstCandidateMs: milliseconds.optional(),
      firstHandshakeMs: milliseconds.optional(),
      firstInfoBlockMs: milliseconds.optional(),
      infoVerifiedMs: milliseconds.optional(),
      verificationReadyMs: milliseconds.optional(),
      metadataReadyMs: milliseconds.optional(),
      selectionCommittedMs: milliseconds.optional(),
    }),
  })
  .refine(
    (snapshot) =>
      Object.values(snapshot.milestones).every(
        (at) => at === undefined || at <= snapshot.elapsedMs
      ),
    'Milestones must not be in the future'
  )

export type MagnetResolution = z.infer<typeof magnetResolutionSchema>

export const discoveryUrlSchema = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => {
    if (!/^(https?|udp):\/\//.test(value) || /[\s,#\\\p{Cc}]/u.test(value))
      return false
    try {
      const url = new URL(value)
      return Boolean(
        url.hostname &&
          !url.username &&
          !url.password &&
          url.port !== '0' &&
          (url.protocol !== 'udp:' || url.port)
      )
    } catch {
      return false
    }
  })

export const discoveryRequestSchema = z.object({
  taskId: z.string().min(1),
  engineGid: z.string().min(1),
})
export const discoveryEditSchema = discoveryRequestSchema.extend({
  attemptId: z.string().regex(/^[a-f0-9]{16}$/),
  trackerRevision: milliseconds,
  trackers: z
    .array(discoveryUrlSchema)
    .max(256)
    .refine(
      (urls) =>
        urls.length === new Set(urls).size &&
        new TextEncoder().encode(urls.join(',')).byteLength <= 65536
    ),
})

export const discoveryRetrySchema = discoveryRequestSchema.extend({
  retry: z.literal(true),
  trackers: discoveryEditSchema.shape.trackers.refine(
    (urls) => urls.length > 0
  ),
})

export const trackerReportSchema = z.object({
  url: z.string(),
  status: z.enum(['working', 'waiting', 'error', 'disabled']),
})

export const discoveryDetailSchema = z.object({
  resolution: magnetResolutionSchema.nullable(),
  budgetMs: milliseconds.nullable(),
  trackers: z.array(z.string()),
  reports: z.array(trackerReportSchema),
  editable: z.boolean(),
  retry: z.boolean().optional(),
  original: z.array(z.string()),
  pinned: z.array(z.string()).optional(),
})

export type DiscoveryEdit = z.infer<typeof discoveryEditSchema>
export type DiscoveryDetail = z.infer<typeof discoveryDetailSchema>
export type TrackerReport = z.infer<typeof trackerReportSchema>
