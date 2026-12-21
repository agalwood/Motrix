import type { PluginRegistry } from '@core/plugin/plugin-registry'
import { describe, expect, it, vi } from 'vitest'
import { FILENAME_TEMPLATE_ID, previewBatchRename } from './batch-rename'

function fixture(legacy = false) {
  const command = FILENAME_TEMPLATE_ID + (legacy ? '.preview' : '.previewBatch')
  const policy = { enabled: true, generation: 1 }
  const registry = {
    get: () => ({
      origin: 'builtin',
      manifest: { contributes: { commands: [{ id: command }] } },
    }),
    policySnapshot: () => ({ ...policy }),
  } as unknown as PluginRegistry
  const host = {
    activate: vi.fn().mockResolvedValue(undefined),
    invokeCommand: vi.fn(),
  }
  return {
    command,
    host,
    policy,
    preview: (rule: string, count = 3) =>
      previewBatchRename({ rule, count, urls: ['private'] }, registry, host),
  }
}

describe('batch filename plugin bridge', () => {
  it('activates the private batch command with only rule and count', async () => {
    const { preview, host, command } = fixture()
    const names = ['03.zip', '02.zip', '01.zip']
    host.invokeCommand.mockResolvedValue({ names })
    expect(await preview('(03-).zip')).toEqual({ names })
    expect(host.invokeCommand).toHaveBeenCalledWith(
      FILENAME_TEMPLATE_ID,
      command,
      { rule: '(03-).zip', count: 3 }
    )
  })
  it('uses the signed single-preview seed once per edit', async () => {
    const { preview, host, command } = fixture(true)
    host.invokeCommand.mockImplementation(async (_, __, { metadata }) => ({
      valid: true,
      output: metadata.rule.replace(':', '_'),
      diagnostics: [],
    }))
    expect(await preview('#A:(Live) (001+2)#.mp3')).toEqual({
      names: ['#A_(Live) 001#.mp3', '#A_(Live) 003#.mp3', '#A_(Live) 005#.mp3'],
    })
    expect(host.invokeCommand).toHaveBeenCalledExactlyOnceWith(
      FILENAME_TEMPLATE_ID,
      command,
      {
        template: '{{meta.rule}}',
        metadata: { rule: expect.any(String) },
        filePath: 'download',
      }
    )
  })
  it('normalizes reserved names and checks length after expanding the counter on older seeds', async () => {
    const { preview, host } = fixture(true)
    host.invokeCommand.mockImplementation(async (_, __, { metadata }) => {
      const name = metadata.rule.replace(/^(COM[1-9])\./, '_$1.')
      return {
        valid: true,
        output: name.slice(0, 240),
        diagnostics: name.length > 240 ? [{ code: 'filename_truncated' }] : [],
      }
    })
    expect(await preview('COM(1+).bin', 2)).toEqual({
      names: ['_COM1.bin', '_COM2.bin'],
    })
    const prefix = 'A'.repeat(235)
    expect(await preview(`${prefix}(1+).txt`, 2)).toEqual({
      names: [`${prefix}1.txt`, `${prefix}2.txt`],
    })
    expect(await preview(`${prefix}(9+).txt`, 2)).toEqual({ error: 'invalid' })
  })
  it.each(['(01+0)', '(Live)', '(01+)(10-)', '(99999999999999999+)'])(
    'rejects an invalid legacy sequence %s',
    async (rule) => {
      const { preview, host } = fixture(true)
      host.invokeCommand.mockResolvedValue({
        valid: true,
        output: rule,
        diagnostics: [],
      })
      expect(await preview(rule)).toEqual({ error: 'invalid' })
    }
  )
  it.each([
    { names: ['one', 'two'] },
    { names: ['one', 'two', 'two'] },
    { names: ['one', 'two', '../other'] },
    { names: ['one', 'two', '界'.repeat(81)] },
  ])('rejects partial, duplicate or unsafe output', async (result) => {
    const { preview, host } = fixture()
    host.invokeCommand.mockResolvedValue(result)
    expect(await preview('(01+)')).toEqual({ error: 'invalid' })
  })
  it('respects plugin disablement and policy changes during preview', async () => {
    const { preview, host, policy } = fixture()
    policy.enabled = false
    expect(await preview('(01+)')).toEqual({ error: 'unavailable' })
    expect(host.activate).not.toHaveBeenCalled()
    policy.enabled = true
    host.invokeCommand.mockImplementation(async () => {
      policy.generation++
      return { names: ['01', '02', '03'] }
    })
    expect(await preview('(01+)')).toEqual({ error: 'unavailable' })
  })
})
