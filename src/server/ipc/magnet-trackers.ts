import { discoveryUrlSchema } from '@shared/schemas/magnet-resolution'

// A remote operator cannot grant themselves access to the engine's loopback.
export function serverMagnetTrackers(): string[] {
  return (process.env.MOTRIX_MAGNET_TRACKERS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((url) => discoveryUrlSchema.safeParse(url).success)
}
