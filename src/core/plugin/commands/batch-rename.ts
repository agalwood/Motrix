import { isDownloadFilename } from '@core/fs/finalize-path'
import type { PluginHost } from '@core/plugin/host/plugin-host'
import type { PluginRegistry } from '@core/plugin/plugin-registry'
import {
  type BatchRenameResult,
  batchRenameInputSchema,
  batchRenameNamesSchema,
} from '@shared/schemas/batch-rename'
import { z } from 'zod'

export const FILENAME_TEMPLATE_ID = 'motrix.filename-template'
const batchCommand = 'motrix.filename-template.previewBatch'
const legacyCommand = 'motrix.filename-template.preview'
const legacyPreview = z.object({
  valid: z.literal(true),
  output: z.string().min(1).max(240),
  diagnostics: z.array(z.object({ code: z.string() })),
})

// The signed 1.1.1 seed has only a single-file preview command. Ask it to
// normalize the literal rule once, then expand the counter in input order.
// This avoids 1,000 worker calls per edit while older seeds are in use.
async function previewLegacy(
  host: Pick<PluginHost, 'invokeCommand'>,
  rule: string,
  count: number
) {
  const result = legacyPreview.safeParse(
    await host.invokeCommand(FILENAME_TEMPLATE_ID, legacyCommand, {
      template: '{{meta.rule}}',
      metadata: { rule },
      filePath: 'download',
    })
  )
  if (
    !result.success ||
    result.data.diagnostics.some((d) => d.code === 'filename_truncated')
  )
    return null
  const pattern = result.data.output
  const tokens = [...pattern.matchAll(/\((\d+)([+-])(\d*)\)/g)]
  if (tokens.length !== 1) return null
  const [token, digits, sign, stride] = tokens[0]
  const step = Number(stride || '1') * (sign === '-' ? -1 : 1)
  let index = Number(digits)
  if (!Number.isSafeInteger(step) || !step) return null
  const names = []
  for (let i = 0; i < count; i++, index += step) {
    if (!Number.isSafeInteger(index)) return null
    names.push(
      pattern.replace(token, String(index).padStart(digits.length, '0'))
    )
  }
  return { names }
}

export async function previewBatchRename(
  raw: unknown,
  registry: Pick<PluginRegistry, 'get' | 'policySnapshot'>,
  host: Pick<PluginHost, 'activate' | 'invokeCommand'>
): Promise<BatchRenameResult> {
  const parsed = batchRenameInputSchema.safeParse(raw)
  if (!parsed.success) return { error: 'invalid' }
  const { rule, count } = parsed.data
  const plugin = registry.get(FILENAME_TEMPLATE_ID)
  const policy = registry.policySnapshot(FILENAME_TEMPLATE_ID)
  if (plugin?.origin !== 'builtin' || !policy?.enabled)
    return { error: 'unavailable' }
  const commands = plugin.manifest.contributes.commands ?? []
  const supports = (id: string) =>
    commands.some((c) => c.id === id && c.execution !== 'operation')
  if (!supports(batchCommand) && !supports(legacyCommand))
    return { error: 'unavailable' }
  try {
    await host.activate(FILENAME_TEMPLATE_ID)
    const response = supports(batchCommand)
      ? await host.invokeCommand(FILENAME_TEMPLATE_ID, batchCommand, {
          rule,
          count,
        })
      : await previewLegacy(host, rule, count)
    const current = registry.policySnapshot(FILENAME_TEMPLATE_ID)
    if (!current?.enabled || current.generation !== policy.generation)
      return { error: 'unavailable' }
    const parsedNames = batchRenameNamesSchema.safeParse(response)
    if (!parsedNames.success) return { error: 'invalid' }
    const { names } = parsedNames.data
    if (
      names.length !== count ||
      new Set(names).size !== count ||
      names.some(
        (name) =>
          !isDownloadFilename(name) ||
          name !== name.trim() ||
          Buffer.byteLength(name) > 240
      )
    ) {
      return { error: 'invalid' }
    }
    return { names }
  } catch {
    return { error: 'unavailable' }
  }
}
