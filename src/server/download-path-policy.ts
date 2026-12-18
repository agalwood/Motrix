import { lstat, open, realpath, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { ensureDirectory } from '@core/fs/ensure-directory'
import { AppError, ErrorCode } from '@shared/errors'
import type { DirectoryErrorCode } from '@shared/schemas/server-directory'

interface DownloadPathEnvironment {
  MOTRIX_DEFAULT_SAVE_DIR?: string
}

export interface ServerDownloadPathPolicyOptions {
  defaultSaveDir: string
  allowedSaveDirsValue?: string
  allowedSaveDirs?: readonly string[]
  pathDelimiter?: string
  /** Platform-provided roots must already exist; never recreate lost mounts. */
  initialize?: boolean
}

export interface ServerDownloadPathPolicy {
  readonly allowedSaveDirs: readonly string[]
  /** 是否显式配置了根目录边界（false 表示 bare-Node 未配置 MOTRIX_ALLOWED_SAVE_DIRS，已默认收敛至 defaultSaveDir）。 */
  readonly hasExplicitAllowedRoots: boolean
  prepareSaveDir(requested: string | undefined): Promise<string>
  authorizeDirectory(requested: string): Promise<AuthorizedServerDirectory>
}

export interface AuthorizedServerDirectory {
  path: string
  canonicalPath: string
  rootPath: string
  modifiedAt?: number
}

export class DirectoryAuthorizationError extends AppError {
  constructor(
    readonly directoryCode: DirectoryErrorCode,
    message: string
  ) {
    super(ErrorCode.TaskCreateFailed, message)
  }
}

interface AllowedRoot {
  configured: string
  canonical: string
}

function pathIsInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

function absolutePath(value: string, label: string): string {
  if (!value || !path.isAbsolute(value) || value.includes('\0')) {
    throw new AppError(
      ErrorCode.SettingsInvalid,
      `${label} must be an absolute path`
    )
  }
  return path.resolve(value)
}

function parseAllowedSaveDirs(
  value: string | undefined,
  delimiter: string
): string[] {
  if (!value?.trim()) return []
  const seen = new Set<string>()
  const roots: string[] = []
  for (const raw of value.split(delimiter)) {
    if (!raw.trim()) continue
    const root = absolutePath(raw.trim(), 'MOTRIX_ALLOWED_SAVE_DIRS entry')
    if (!seen.has(root)) {
      seen.add(root)
      roots.push(root)
    }
  }
  return roots
}

function pathFailure(message: string, cause?: unknown): AppError {
  return new AppError(ErrorCode.TaskCreateFailed, message, cause)
}

async function ensureSaveDirectory(candidate: string): Promise<void> {
  try {
    await ensureDirectory(candidate)
    const info = await stat(candidate)
    if (!info.isDirectory()) {
      throw pathFailure(`Save directory is not a directory: ${candidate}`)
    }
  } catch (cause) {
    if (cause instanceof AppError) throw cause
    throw pathFailure(`Save directory cannot be created: ${candidate}`, cause)
  }
}

async function ensureWritable(candidate: string): Promise<void> {
  const probe = path.join(
    candidate,
    `.motrix-write-test-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`
  )
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(probe, 'wx', 0o600)
    await handle.close()
    handle = undefined
    await unlink(probe)
  } catch (cause) {
    await handle?.close().catch(() => undefined)
    await unlink(probe).catch(() => undefined)
    throw pathFailure(`Save directory is not writable: ${candidate}`, cause)
  }
}

async function deepestExistingAncestor(candidate: string): Promise<string> {
  let current = candidate
  for (;;) {
    try {
      await lstat(current)
      return current
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
      const parent = path.dirname(current)
      if (parent === current) throw cause
      current = parent
    }
  }
}

class DownloadPathPolicy implements ServerDownloadPathPolicy {
  readonly allowedSaveDirs: readonly string[]

  constructor(
    private readonly defaultSaveDir: string,
    private readonly allowedRoots: readonly AllowedRoot[],
    readonly hasExplicitAllowedRoots: boolean
  ) {
    this.allowedSaveDirs = allowedRoots.map((root) => root.configured)
  }

  private resolveCandidate(requested: string): {
    candidate: string
    matchingRoots: AllowedRoot[]
  } {
    let candidate = absolutePath(requested, 'Save directory')
    let matchingRoots = this.allowedRoots.filter((root) =>
      pathIsInside(root.configured, candidate)
    )
    // Older settings persist canonical paths. Map only a canonical subtree of
    // a configured root back to its logical alias, then repeat both checks.
    if (this.allowedRoots.length > 0 && matchingRoots.length === 0) {
      const alias = this.allowedRoots
        .filter((root) => pathIsInside(root.canonical, candidate))
        .sort((a, b) => b.canonical.length - a.canonical.length)[0]
      if (alias) {
        candidate = path.join(
          alias.configured,
          path.relative(alias.canonical, candidate)
        )
        matchingRoots = this.allowedRoots.filter((root) =>
          pathIsInside(root.configured, candidate)
        )
      }
    }
    // 始终 fail-closed：即使 allowedRoots 为空（例如 NAS 无授权共享）也拒绝一切路径
    if (matchingRoots.length === 0) {
      throw new DirectoryAuthorizationError(
        'outsideRoots',
        `Save directory is outside MOTRIX_ALLOWED_SAVE_DIRS: ${candidate}`
      )
    }
    return { candidate, matchingRoots }
  }

  private checkCanonical(
    candidate: string,
    canonical: string,
    roots: readonly AllowedRoot[]
  ): AllowedRoot {
    const matching = roots
      .filter((root) => pathIsInside(root.canonical, canonical))
      .sort((a, b) => b.configured.length - a.configured.length)
    if (matching.length === 0) {
      throw new DirectoryAuthorizationError(
        'outsideRoots',
        `Save directory resolves outside the allowed root: ${candidate}`
      )
    }
    return matching[0]
  }

  async authorizeDirectory(
    requested: string
  ): Promise<AuthorizedServerDirectory> {
    const { candidate, matchingRoots } = this.resolveCandidate(requested)
    const canonical = await realpath(candidate)
    const root = this.checkCanonical(candidate, canonical, matchingRoots)
    const info = await stat(canonical)
    if (!info.isDirectory()) {
      throw new DirectoryAuthorizationError(
        'notDirectory',
        'Save directory is not a directory'
      )
    }
    return {
      path: candidate,
      canonicalPath: canonical,
      rootPath: root.configured,
      ...(Number.isFinite(info.mtimeMs) ? { modifiedAt: info.mtimeMs } : {}),
    }
  }

  async prepareSaveDir(requested: string | undefined): Promise<string> {
    const raw =
      requested === undefined || requested === ''
        ? this.defaultSaveDir
        : requested
    const { candidate, matchingRoots } = this.resolveCandidate(raw)

    const ancestor = await deepestExistingAncestor(candidate)
    const canonicalAncestor = await realpath(ancestor)
    this.checkCanonical(candidate, canonicalAncestor, matchingRoots)

    await ensureSaveDirectory(candidate)
    const canonical = await realpath(candidate)
    this.checkCanonical(candidate, canonical, matchingRoots)
    await ensureWritable(canonical)
    return canonical
  }
}

export function resolveServerDefaultSaveDir(
  env: DownloadPathEnvironment,
  fallback: string
): string {
  return absolutePath(
    env.MOTRIX_DEFAULT_SAVE_DIR?.trim() || fallback,
    env.MOTRIX_DEFAULT_SAVE_DIR?.trim()
      ? 'MOTRIX_DEFAULT_SAVE_DIR'
      : 'Server default save directory'
  )
}

export async function createServerDownloadPathPolicy(
  options: ServerDownloadPathPolicyOptions
): Promise<ServerDownloadPathPolicy> {
  const defaultSaveDir = absolutePath(
    options.defaultSaveDir,
    'MOTRIX_DEFAULT_SAVE_DIR'
  )
  let hasExplicitAllowedRoots: boolean
  let configuredRoots: string[]
  if (options.allowedSaveDirs !== undefined) {
    // 显式数组（如 NAS 共享目录列表）：空数组代表零授权，不得回退到 defaultSaveDir
    hasExplicitAllowedRoots = true
    configuredRoots = options.allowedSaveDirs.map((value) =>
      absolutePath(value, 'Allowed save directory')
    )
  } else if (options.allowedSaveDirsValue !== undefined) {
    // 显式设置环境变量但内容为空/无效时 fail-closed 报错，防止误配置
    const parsed = parseAllowedSaveDirs(
      options.allowedSaveDirsValue,
      options.pathDelimiter ?? path.delimiter
    )
    if (parsed.length === 0) {
      throw new AppError(
        ErrorCode.SettingsInvalid,
        'MOTRIX_ALLOWED_SAVE_DIRS must contain at least one absolute path'
      )
    }
    hasExplicitAllowedRoots = true
    configuredRoots = parsed
  } else {
    // bare-Node 未设置 MOTRIX_ALLOWED_SAVE_DIRS 时默认收敛至 defaultSaveDir
    hasExplicitAllowedRoots = false
    configuredRoots = [defaultSaveDir]
  }
  const allowedRoots: AllowedRoot[] = []
  for (const configured of configuredRoots) {
    if (options.initialize !== false) await ensureSaveDirectory(configured)
    const canonical = await realpath(configured)
    if (!(await stat(canonical)).isDirectory())
      throw new Error('Save root is not a directory')
    if (options.initialize !== false) await ensureWritable(canonical)
    allowedRoots.push({ configured, canonical })
  }

  const policy = new DownloadPathPolicy(
    defaultSaveDir,
    allowedRoots,
    hasExplicitAllowedRoots
  )
  if (options.initialize === false) return policy
  // 未显式配置根目录时，defaultSaveDir 已在上方完成创建与可写校验，避免重复探针
  if (!hasExplicitAllowedRoots) return policy
  try {
    await policy.prepareSaveDir(defaultSaveDir)
  } catch (error) {
    if (
      error instanceof DirectoryAuthorizationError &&
      error.directoryCode === 'outsideRoots'
    ) {
      throw new AppError(
        ErrorCode.SettingsInvalid,
        'MOTRIX_DEFAULT_SAVE_DIR must be inside MOTRIX_ALLOWED_SAVE_DIRS',
        error
      )
    }
    throw error
  }
  return policy
}
