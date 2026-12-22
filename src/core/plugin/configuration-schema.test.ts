import { describe, expect, it } from 'vitest'
import { pluginConfigurationFields } from './configuration-schema'

describe('pluginConfigurationFields', () => {
  it('collects explicit defaults and secrets only from top-level properties', () => {
    const { schemaDefaults, secretFields } = pluginConfigurationFields({
      contributes: {
        configuration: {
          schema: {
            type: 'object',
            properties: {
              apiKey: { type: 'string', secret: true },
              quality: { type: 'string' },
              retries: { type: 'integer', default: 0 },
              custom: { type: 'array', default: [] },
              category: { type: 'null', default: null },
              nested: {
                type: 'object',
                properties: {
                  key: { type: 'string', secret: true, default: '' },
                },
              },
            },
          },
        },
      },
    })

    expect([...secretFields]).toEqual(['apiKey'])
    expect(schemaDefaults).toEqual({ retries: 0, custom: [], category: null })
  })

  it('is empty for a missing or malformed configuration schema', () => {
    const empty = { schemaDefaults: {}, secretFields: new Set() }
    expect(pluginConfigurationFields(undefined)).toEqual(empty)
    expect(
      pluginConfigurationFields({
        contributes: { configuration: { schema: null } },
      })
    ).toEqual(empty)
  })
})
