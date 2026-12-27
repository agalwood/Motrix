import type { DownloadTask } from './task'

export interface YtdlpRestartInfo {
  pageUrl: string
  mode: 'mp4' | 'webm'
  rowId: string
  /** Name of the fixed piece folder (resume-<id>) that keeps partial files. */
  tmpDirName?: string
}

/** Only names like resume-abc123 are allowed. */
export function isResumeDirName(name: unknown): name is string {
  return typeof name === 'string' && /^resume-[A-Za-z0-9_-]{1,80}$/.test(name)
}

/** Saved restart info of an engine yt-dlp download, or null. */
export function readYtdlpRestart(
  t: Pick<DownloadTask, 'instances'>
): YtdlpRestartInfo | null {
  for (const i of t.instances) {
    const r = i.payload?.ytdlpRestart as Partial<YtdlpRestartInfo> | undefined
    if (
      r &&
      typeof r.pageUrl === 'string' &&
      (r.mode === 'mp4' || r.mode === 'webm') &&
      typeof r.rowId === 'string'
    ) {
      return {
        pageUrl: r.pageUrl,
        mode: r.mode,
        rowId: r.rowId,
        ...(isResumeDirName(r.tmpDirName) ? { tmpDirName: r.tmpDirName } : {}),
      }
    }
  }
  return null
}

export interface YtdlpRedownloadInfo {
  pageUrl: string
  mode: 'mp4' | 'webm'
  rowId?: string
}

/** Link, mode and row of a yt-dlp download (engine or direct), or null. */
export function readYtdlpRedownload(
  t: Pick<DownloadTask, 'instances'>
): YtdlpRedownloadInfo | null {
  const restart = readYtdlpRestart(t)
  if (restart) {
    return {
      pageUrl: restart.pageUrl,
      mode: restart.mode,
      rowId: restart.rowId,
    }
  }
  for (const i of t.instances) {
    const j = i.payload?.ytdlpJob as Record<string, unknown> | undefined
    if (
      j &&
      typeof j.pageUrl === 'string' &&
      (j.mode === 'mp4' || j.mode === 'webm')
    ) {
      return {
        pageUrl: j.pageUrl,
        mode: j.mode,
        ...(typeof j.rowId === 'string' && j.rowId ? { rowId: j.rowId } : {}),
      }
    }
  }
  return null
}
