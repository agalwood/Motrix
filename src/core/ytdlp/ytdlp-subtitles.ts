import path from 'node:path'
import { getLogger } from '@core/logger'
import { safeYtdlpArgs, spawnResolve } from '@core/media/ytdlp/ytdlp-execution'
import type { SpawnLike } from '@core/media/ytdlp/ytdlp-locator'
import type { YtdlpDownloadDeps } from './ytdlp-download'
import { cleanText, cleanYtDlpError } from './ytdlp-runner'

const log = getLogger('ytdlp-subtitles')
const TIMEOUT_MS = 90_000

export interface SubtitleJob {
  exe: string
  pageUrl: string
  saveDir: string
  /** The video file name. The subtitle gets the same name, without the extension. */
  finalName: string
  tracks: Array<{ language: string; automatic: boolean }>
  proxy?: string
}

function buildSubtitleArgs(job: SubtitleJob): string[] {
  const stem = job.finalName.replace(/\.[^.]+$/, '')
  const langs = [...new Set(job.tracks.map((t) => t.language))]
  return [
    // Same safe options as the search: no config files, plugins or cookies.
    '--ignore-config',
    '--no-config-locations',
    '--no-cookies',
    '--no-cookies-from-browser',
    '--no-cache-dir',
    '--no-plugin-dirs',
    '--no-remote-components',
    '--no-playlist',
    '--skip-download',
    ...(job.tracks.some((t) => !t.automatic) ? ['--write-subs'] : []),
    ...(job.tracks.some((t) => t.automatic) ? ['--write-auto-subs'] : []),
    '--sub-langs',
    langs.join(','),
    '--sub-format',
    'vtt/best',
    // Explicitly empty disables HTTP_PROXY and similar from the system.
    '--proxy',
    job.proxy ?? '',
    '-o',
    `${path.join(job.saveDir, stem).replace(/%/g, '%%')}.%(ext)s`,
    // The link goes through stdin, not the command line.
    '--batch-file',
    '-',
  ]
}

/** Runs yt-dlp for the subtitle files. Never rejects: a problem is only logged. */
export async function downloadSubtitles(
  job: SubtitleJob,
  spawnImpl: SpawnLike
): Promise<void> {
  // Same proxy rule as the search, in case the setting changed since then.
  if (!safeYtdlpArgs(job.proxy)) {
    log.warn('subtitle download skipped: unsupported proxy')
    return
  }
  try {
    const run = await spawnResolve(
      job.exe,
      buildSubtitleArgs(job),
      TIMEOUT_MS,
      spawnImpl,
      { input: `${job.pageUrl}\n` }
    )
    if (run.code === 0) {
      log.info({ finalName: job.finalName }, 'subtitle download finished')
      return
    }
    log.warn(
      { code: run.code, reason: cleanText(cleanYtDlpError(run.stderr)) },
      'subtitle download failed'
    )
  } catch (error) {
    log.warn({ err: error }, 'subtitle download failed to run')
  }
}

/**
 * Wraps the start functions so that, after the first row has started, the
 * subtitles are fetched once, named like that row.
 */
export function withSubtitles(
  deps: YtdlpDownloadDeps,
  onFirstStart: (finalName: string) => void
): YtdlpDownloadDeps {
  let fired = false
  const wrap =
    <J extends { finalName: string }>(
      fn: (job: J) => Promise<{ taskId: string }>
    ) =>
    async (job: J) => {
      const started = await fn(job)
      if (!fired) {
        fired = true
        onFirstStart(job.finalName)
      }
      return started
    }
  const out: YtdlpDownloadDeps = { ...deps, dispatch: wrap(deps.dispatch) }
  if (deps.dispatchAudio) out.dispatchAudio = wrap(deps.dispatchAudio)
  if (deps.dispatchDirect) out.dispatchDirect = wrap(deps.dispatchDirect)
  if (deps.dispatchHls) out.dispatchHls = wrap(deps.dispatchHls)
  return out
}
