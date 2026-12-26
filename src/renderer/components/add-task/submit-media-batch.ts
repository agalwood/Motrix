import { invalidateTaskList } from '@renderer/hooks/use-task-list'
import { mediaSelection } from '@renderer/lib/media-selection'
import {
  type AddTaskFormValues,
  formValuesToTaskCreateRequest,
  type MediaBatch,
} from '@shared/schemas/add-task'
import type { MediaSubmissionOption } from '@shared/schemas/media-selection'
import {
  forgetPendingCreates,
  identifyCreateInputs,
  type PendingCreateInput,
  rememberPendingCreates,
} from './pending-create-inputs'

type Links = Extract<AddTaskFormValues, { tab: 'links' }>

/** Both entry points submit one queue batch with a stable ID per selected output. */
export async function submitMediaBatch(
  values: Links,
  batch: MediaBatch,
  pending: { current: PendingCreateInput[] },
  names?: readonly string[]
) {
  const base = formValuesToTaskCreateRequest(values)
  if (
    base.type !== 'http' ||
    base.uris.length !== 1 ||
    (names && names.length !== batch.formats.length)
  )
    throw new Error('Invalid media draft')
  const requests = batch.formats.map((format, index) => ({
    ...base,
    parseAsVideo: true,
    mediaFormatKey: format.key,
    filename: batch.formats.length === 1 ? base.filename : names?.[index],
  }))
  const subtitles = [...new Set(batch.subtitles)].sort()
  const tracks = (index: number) =>
    batch.formats[index].kind === 'video' ? subtitles : []
  const inputs = identifyCreateInputs(requests, pending.current, (index) =>
    JSON.stringify(tracks(index))
  )
  pending.current = inputs
  rememberPendingCreates(inputs)
  const options: Record<string, MediaSubmissionOption> = {}
  for (const [index, input] of inputs.entries()) {
    options[input.id] = {
      previewId: batch.previewId,
      mode: 'download',
      choice: {
        height: null,
        subtitles: tracks(index),
      },
    }
  }
  await mediaSelection({
    action: 'prepare',
    options,
    requests: requests.map((request, i) => ({
      ...request,
      requestId: inputs[i].id,
    })),
  })
  forgetPendingCreates(inputs.map((input) => input.id))
  pending.current = []
  invalidateTaskList()
  return inputs[0].id
}
