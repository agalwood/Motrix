import { parseQualityHint } from '@core/media/ytdlp/quality-hint'
import type { DownloadSubmitParams } from '@motrix/mdxp'
import nativeExtensions from '@shared/config/native-messaging-extensions.json' with {
  type: 'json',
}
import { classifyMediaUrl, isYouTubeUrl } from '@shared/lib/media-url'
import type { ClientIdentity } from '@shared/protocol/bridge'

export function isStoreExtension(identity: ClientIdentity): boolean {
  return (
    identity.kind === 'extension' &&
    identity.browser === 'chromium' &&
    nativeExtensions.chromium.includes(identity.extensionId)
  )
}

function isYouTubeCdn(value: string): boolean {
  const host = URL.parse(value)?.hostname.replace(/\.$/, '')
  return (
    host === 'googlevideo.com' || host?.endsWith('.googlevideo.com') === true
  )
}

export function isStoreExcludedMediaUrl(value: string): boolean {
  return isYouTubeUrl(value) || isYouTubeCdn(value)
}

export function isStoreExcludedSubmission(
  params: DownloadSubmitParams
): boolean {
  const { selection, meta, source } = params
  if (selection.kind === 'magnet') return false
  const resources =
    selection.kind === 'mux'
      ? [selection.video.url, selection.audio.url]
      : [selection.primary.url]
  if (resources.some(isYouTubeCdn)) return true
  if (
    !isStoreExcludedMediaUrl(source.pageUrl) &&
    !resources.some(isStoreExcludedMediaUrl)
  )
    return false
  return (
    selection.kind !== 'direct' ||
    meta.qualityLabel === 'page-auto' ||
    meta.qualityLabel === 'auto' ||
    !!parseQualityHint(meta.qualityLabel) ||
    (isYouTubeUrl(selection.primary.url) &&
      classifyMediaUrl(selection.primary.url) === 'video-page')
  )
}
