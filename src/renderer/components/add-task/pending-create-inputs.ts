import { sha256 } from '@noble/hashes/sha2.js'
import type { TaskCreateRequest } from '@shared/schemas/add-task'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'

const storageKey = 'motrix.pending-create-inputs.v1'
const pendingInputSchema = z.object({
  id: z.uuid(),
  identity: z.string().regex(/^[0-9a-f]{64}$/),
})
export type PendingCreateInput = z.infer<typeof pendingInputSchema>

/** Keep only opaque receipts, never URLs, headers, cookies or proxy credentials. */
export function createInputIdentity(request: unknown): string {
  return Array.from(
    sha256(new TextEncoder().encode(JSON.stringify(request))),
    (byte) => byte.toString(16).padStart(2, '0')
  ).join('')
}

export function readPendingCreates(): PendingCreateInput[] {
  try {
    const parsed = z
      .array(pendingInputSchema)
      .safeParse(JSON.parse(localStorage.getItem(storageKey) ?? '[]'))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export function identifyCreateInputs(
  requests: TaskCreateRequest[],
  previous: PendingCreateInput[],
  scope?: string | ((index: number) => string | undefined)
): PendingCreateInput[] {
  const unused = [
    ...new Map(
      [...readPendingCreates(), ...previous].map((input) => [input.id, input])
    ).values(),
  ]
  return requests.map((request, position) => {
    const context = typeof scope === 'function' ? scope(position) : scope
    const identity = createInputIdentity(
      context === undefined ? request : { scope: context, request }
    )
    const index = unused.findIndex((input) => input.identity === identity)
    return index < 0 ? { id: uuidv7(), identity } : unused.splice(index, 1)[0]
  })
}

export function rememberPendingCreate(input: PendingCreateInput): void {
  rememberPendingCreates([input])
}

export function rememberPendingCreates(inputs: PendingCreateInput[]) {
  const ids = new Set(inputs.map((input) => input.id))
  savePendingCreates([
    ...readPendingCreates().filter((input) => !ids.has(input.id)),
    ...inputs,
  ])
}

export function forgetPendingCreate(id: string): void {
  forgetPendingCreates([id])
}
export function forgetPendingCreates(ids: string[]) {
  const remove = new Set(ids)
  savePendingCreates(
    readPendingCreates().filter((entry) => !remove.has(entry.id))
  )
}

function savePendingCreates(inputs: PendingCreateInput[]): void {
  try {
    if (inputs.length) localStorage.setItem(storageKey, JSON.stringify(inputs))
    else localStorage.removeItem(storageKey)
  } catch {
    // The live draft still retains its IDs when browser storage is unavailable.
  }
}
