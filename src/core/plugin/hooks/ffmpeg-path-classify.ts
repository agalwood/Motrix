// src/core/plugin/hooks/ffmpeg-path-classify.ts
// Pure path classifier for ffmpeg outputs. Categorises a user-supplied output
// path as belonging to the current task's saveDir, the plugin's storage root,
// or "other" (rejected). No IO; no symlink resolution at this layer (the
// FfmpegStaging / fs.storage capabilities handle realpath/symlink guards).

import path from 'node:path'

export type FfmpegOutputKind = 'saveDir' | 'pluginStorage' | 'other'

// 匹配 FFmpeg 协议前缀（如 http:, file:, concat:, tee:, pipe:），排除 Windows 单盘符（如 C:\）
const FFMPEG_PROTOCOL_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/

/** 拦截可能被 FFmpeg 解析为选项、协议 URI 或控制字符的非法路径语法。 */
export function isForbiddenFfmpegPathSyntax(value: string): boolean {
  if (!value?.trim()) return true
  if (value.startsWith('-')) return true
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) {
    return true
  }
  if (value.startsWith('\\\\')) return true
  if (
    FFMPEG_PROTOCOL_PREFIX_RE.test(value) &&
    !WINDOWS_DRIVE_PREFIX_RE.test(value)
  ) {
    return true
  }
  // 禁止除 Windows 盘符首字符之外的任何冒号（防止协议、ADS 与驱动器相对路径）
  const colonStart = WINDOWS_DRIVE_PREFIX_RE.test(value) ? 2 : 0
  if (value.includes(':', colonStart)) return true
  return false
}

/**
 * Classify `userOutput` against the current task's `saveDir` and the
 * calling plugin's `pluginStorageRoot`. `userOutput` may be absolute or
 * relative; relative paths resolve against `saveDir` (the bridge's
 * historical convention — keeps muxed-output writes ergonomic for plugin
 * authors who just say `output: 'final.mp4'`).
 *
 * Both roots are normalised to drop any trailing separator so that
 * `/tmp/save/` and `/tmp/save` behave identically. Comparison is exact
 * prefix + separator boundary so `/tmp/task-1` doesn't match `/tmp/task-12`.
 */
export function classifyFfmpegOutput(
  userOutput: string,
  saveDir: string,
  pluginStorageRoot: string
): FfmpegOutputKind {
  if (isForbiddenFfmpegPathSyntax(userOutput)) return 'other'
  const sd = saveDir.replace(/[/\\]+$/, '')
  const ps = pluginStorageRoot.replace(/[/\\]+$/, '')
  // Empty roots are degenerate: '' + path.sep matches every absolute path.
  // Reject rather than silently misclassify; callers must supply real roots.
  if (!sd || !ps) return 'other'

  const resolved = path.resolve(sd, userOutput)
  if (resolved === sd || resolved.startsWith(sd + path.sep)) return 'saveDir'
  if (resolved === ps || resolved.startsWith(ps + path.sep))
    return 'pluginStorage'
  return 'other'
}
