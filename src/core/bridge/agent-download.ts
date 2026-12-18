import path from 'node:path'
import { resolveDesktopDirectory } from '@core/settings/directory-preferences'
import { ErrorCodes, makeMdxpError } from '@motrix/mdxp'

/**
 * Paired clients have no directory picker. Without administrator-enforced
 * roots, only the current default is delegated. Resolve the trusted setting,
 * never probe an arbitrary client path or infer grants from download history.
 */
export function createPairedDownloadPolicy(
  getDefault: () => string,
  server?: {
    readonly allowedSaveDirs: readonly string[]
    readonly hasExplicitAllowedRoots?: boolean
    prepareSaveDir(requested: string): Promise<string>
    authorizeDirectory(requested: string): Promise<{ canonicalPath: string }>
  }
) {
  const hasExplicitRoots = () =>
    Boolean(
      server &&
        (server.hasExplicitAllowedRoots ?? server.allowedSaveDirs.length > 0)
    )
  const denied = () =>
    makeMdxpError(
      ErrorCodes.PermissionDenied,
      'Download directory is not authorized'
    )
  const prepareSaveDir = async (requested: string): Promise<string> => {
    try {
      if (server && hasExplicitRoots()) {
        // Keep NAS account checks and canonical root checks in the host.
        return await server.prepareSaveDir(requested)
      }
      const configured = getDefault()
      const canonical = await resolveDesktopDirectory(configured)
      if (
        path.isAbsolute(requested) &&
        (path.resolve(requested) === path.resolve(configured) ||
          path.resolve(requested) === canonical)
      ) {
        return server ? await server.prepareSaveDir(canonical) : canonical
      }
    } catch {
      // Directory errors can contain local paths or disclose permissions.
    }
    throw denied()
  }
  return {
    prepareSaveDir,
    // Metadata discovery and engine startup can outlive a directory grant.
    // Recheck the physical destination without creating directories again.
    async revalidateSaveDir(prepared: string): Promise<void> {
      try {
        const current =
          server && hasExplicitRoots()
            ? (await server.authorizeDirectory(prepared)).canonicalPath
            : await resolveDesktopDirectory(getDefault())
        if (current === prepared) return
      } catch {
        // Keep local path details out of the client response.
      }
      throw denied()
    },
  }
}
