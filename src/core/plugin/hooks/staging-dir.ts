// src/core/plugin/hooks/staging-dir.ts
// Transparent ffmpeg output-path redirection into an isolated staging dir
// for the beforeFinalize hook phase. On chain commit the host promotes one
// staged file to the real saveDir; any remaining staged files are discarded.
//
// Architecture: stays inside src/core/ — no electron, no @main/, no @server/.

import { lstat, mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { resolveDeepInsideSandbox } from '@core/plugin/capabilities/fs-sandbox'
import { AppError, ErrorCode } from '@shared/errors'

export interface StagingOptions {
  pluginsDir: string
  taskId: string
  pluginId: string
  saveDir: string
  quotaBytes: number // e.g. 4 * 1024 ** 3 (4 GiB)
}

export class FfmpegStaging {
  private readonly mappings = new Map<string, string>()

  constructor(private readonly opts: StagingOptions) {}

  get dir(): string {
    return path.join(
      this.opts.pluginsDir,
      this.opts.pluginId,
      'staging',
      this.opts.taskId
    )
  }

  /**
   * Redirect a user-supplied output path that resolves under saveDir into
   * the staging directory. Paths that land outside saveDir are passed through
   * unchanged so the plugin retains full control over non-saveDir outputs.
   *
   * saveDir trailing slashes are normalised so `/tmp/save/` and `/tmp/save`
   * behave identically.
   */
  redirectOutput(userOutput: string): string {
    if (userOutput.includes('\0')) {
      throw new AppError(
        ErrorCode.PluginRuntimeFault,
        'plugin.ffmpeg.destination_phase_disallowed'
      )
    }
    const saveDir = this.opts.saveDir.replace(/[/\\]+$/, '')
    const resolved = path.resolve(saveDir, userOutput)
    if (!resolved.startsWith(saveDir + path.sep) && resolved !== saveDir) {
      return userOutput // not saveDir-bound; pass through unchanged
    }
    const rel = path.relative(saveDir, resolved)
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new AppError(
        ErrorCode.PluginRuntimeFault,
        'plugin.ffmpeg.destination_phase_disallowed'
      )
    }
    const stagedPath = path.resolve(this.dir, rel)
    const stagedRel = path.relative(this.dir, stagedPath)
    if (
      !stagedRel ||
      stagedRel === '..' ||
      stagedRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(stagedRel)
    ) {
      throw new AppError(
        ErrorCode.PluginRuntimeFault,
        'plugin.ffmpeg.destination_phase_disallowed'
      )
    }
    this.mappings.set(resolved, stagedPath)
    return stagedPath
  }

  /** 对 saveDir 目标做 canonical 校验、配额检查与防 symlink 覆写保护后返回暂存绝对路径。 */
  async resolveSafeStagedOutput(userOutput: string): Promise<string> {
    const saveDir = this.opts.saveDir.replace(/[/\\]+$/, '')
    const canonicalTarget = await resolveDeepInsideSandbox(saveDir, userOutput)
    const rel = path.relative(
      await resolveDeepInsideSandbox(saveDir, '.'),
      canonicalTarget
    )
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      throw new AppError(
        ErrorCode.PluginRuntimeFault,
        'plugin.ffmpeg.destination_phase_disallowed'
      )
    }
    await this.ensureDir()
    await this.assertQuota()
    const canonicalStaged = await resolveDeepInsideSandbox(this.dir, rel)
    // 确保暂存目标所在父目录已创建且自身非已有 symlink 或目录
    const stagedParent = path.dirname(canonicalStaged)
    await mkdir(stagedParent, { recursive: true })
    await resolveDeepInsideSandbox(
      this.dir,
      path.relative(this.dir, stagedParent)
    )
    try {
      const info = await lstat(canonicalStaged)
      if (info.isSymbolicLink() || info.isDirectory()) {
        throw new AppError(
          ErrorCode.PluginRuntimeFault,
          'plugin.ffmpeg.destination_phase_disallowed'
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.mappings.set(path.resolve(saveDir, userOutput), canonicalStaged)
    this.mappings.set(canonicalTarget, canonicalStaged)
    return canonicalStaged
  }

  async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
  }

  async assertQuota(): Promise<void> {
    let total = 0
    const entries = await readdir(this.dir, {
      recursive: true,
      withFileTypes: true,
    })
    for (const e of entries) {
      if (e.isFile()) {
        total += (await stat(path.join(e.parentPath, e.name))).size
      }
    }
    if (total > this.opts.quotaBytes) {
      throw new AppError(
        ErrorCode.PluginRuntimeFault,
        'plugin.ffmpeg.staging_quota_exceeded'
      )
    }
  }

  mappedArtifact(finalFilePath: string): string | undefined {
    const saveDir = this.opts.saveDir.replace(/[/\\]+$/, '')
    return this.mappings.get(path.resolve(saveDir, finalFilePath))
  }

  async discard(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true })
  }

  /**
   * Legacy startup cleanup is deliberately fail-closed. Finalize staging may
   * be referenced by a durable journal and must be recovered by the finalize
   * recovery service after identity verification.
   */
  static async cleanupOrphans(pluginsDir: string): Promise<void> {
    await readdir(pluginsDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
  }
}
