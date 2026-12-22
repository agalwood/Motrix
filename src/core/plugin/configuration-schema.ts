import type { PluginManifest } from '@shared/types/plugin'

export function pluginConfigurationFields(
  manifest: Pick<PluginManifest, 'contributes'> | undefined
) {
  const schema = manifest?.contributes?.configuration?.schema
  const properties =
    schema &&
    typeof schema === 'object' &&
    'properties' in schema &&
    schema.properties &&
    typeof schema.properties === 'object' &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {}
  const secretFields = new Set<string>()
  const schemaDefaults: Record<string, unknown> = Object.create(null)
  for (const [key, property] of Object.entries(properties)) {
    if (!property || typeof property !== 'object') continue
    if ('secret' in property && property.secret === true) {
      secretFields.add(key)
    }
    if ('default' in property && property.default !== undefined) {
      schemaDefaults[key] = property.default
    }
  }
  return { schemaDefaults, secretFields }
}
