import type { TaskErrorFields } from '@shared/task-error/descriptor'

/** Only sanitized structured fields cross the media worker boundary. */
export class MediaTransferError extends Error {
  constructor(readonly fields: Omit<TaskErrorFields, 'errorMessage'>) {
    super('media-transfer-failed')
  }
}
