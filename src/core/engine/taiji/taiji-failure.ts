import { DownloadErrorCode as Code } from '@shared/errors'

// Match the canonical code exactly. Neither the engine's free-form text nor
// an unknown code may become an i18n key, template parameter or media log.
export function taijiFailure(kind: string | undefined) {
  const reason = (errorCode: Code, errorDetailKey: string | null = null) => ({
    errorCode,
    errorDetailKey,
    errorDetailParams: null,
    errorMessage: null,
  })
  switch (kind) {
    case 'taiji.http.mirror_mismatch':
      return reason(Code.ServerError, 'task.error.detail.sourceMismatch')
    case 'taiji.http.no_source':
      return reason(Code.ServerError, 'task.error.detail.noSource')
    case 'taiji.http.total_length_exceeded':
      return reason(Code.Unknown, 'task.error.detail.fileTooLarge')
    case 'taiji.http.range_ignored':
    case 'taiji.http.bad_range':
    case 'taiji.http.ftp_resume_unsupported':
      return reason(Code.ServerError, 'task.error.detail.resumeUnsupported')
    case 'taiji.http.redirect_to_restricted_ip':
    case 'taiji.http.insecure_redirect':
    case 'taiji.media.ssrf_blocked':
    case 'taiji.media.template_unsafe':
      return reason(Code.Unknown, 'task.error.detail.unsafeTarget')
    case 'taiji.http.cookie_file':
    case 'taiji.http.cookie_file_too_large':
      return reason(Code.Unauthorized, 'task.error.detail.cookieFile')
    case 'taiji.auth.failed':
      return reason(Code.Unauthorized)
    case 'taiji.http.path_conflict':
      return reason(Code.Unknown, 'task.error.detail.pathConflict')
    case 'taiji.http.coordinator_stopped':
      return reason(Code.Unknown, 'task.error.detail.transferStopped')
    case 'taiji.media.ffmpeg_missing':
      return reason(Code.Unknown, 'task.error.detail.ffmpegMissing')
    case 'taiji.media.staging_quota_exceeded':
      return reason(Code.Unknown, 'task.error.detail.stagingQuota')
    case 'taiji.media.staging':
    case 'taiji.media.cross_volume':
      return reason(Code.FileWriteError)
    case 'taiji.media.segment_decrypt_failed':
    case 'taiji.media.key_invalid':
      return reason(Code.Unknown, 'task.error.detail.decryptFailed')
    case 'taiji.media.not_media':
    case 'taiji.media.manifest_too_large':
    case 'taiji.media.live_unsupported':
    case 'taiji.media.sample_aes_unsupported':
    case 'taiji.media.session_key_unsupported':
    case 'taiji.media.iframes_unsupported':
    case 'taiji.media.manifest_parse':
    case 'taiji.media.variant_policy':
    case 'taiji.media.probe_expired':
      return reason(Code.Unknown, 'task.error.detail.mediaUnsupported')
    case 'taiji.media.remux_verify_failed':
      return reason(Code.Unknown, 'task.error.detail.muxFailed')
    default:
      return undefined
  }
}
