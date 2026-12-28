import type { MediaFormat } from '../schemas/media-format'
import type { MediaCatalog, MediaChoice } from '../schemas/media-selection'

/** The host ranks executable plans. The compact picker only collapses
 * equivalent presentation rows, never combines tracks or invents formats. */
export function compactMediaFormats(catalog: MediaCatalog): MediaFormat[] {
  const groups = new Map<string, MediaFormat>()
  for (const row of catalog.formats ?? []) {
    const group = JSON.stringify([
      row.entry?.index,
      row.kind,
      row.height,
      row.videoOnly,
    ])
    if (!groups.has(group) || row.key === catalog.defaultFormatKey)
      groups.set(group, row)
  }
  return [...groups.values()]
}

export function selectedMediaFormat(
  catalog: MediaCatalog,
  choice: MediaChoice
) {
  if (choice.formatKey) {
    return catalog.formats?.find(
      (row) =>
        row.key === choice.formatKey && (row.height ?? null) === choice.height
    )
  }
  if (choice.height === null) {
    if (catalog.defaultAvailable === false) return
    return catalog.formats?.find((row) => row.key === catalog.defaultFormatKey)
  }
  // A height alone is safe for old drafts only if it identifies one item.
  const matches = compactMediaFormats(catalog).filter(
    (row) => row.kind === 'video' && row.height === choice.height
  )
  return matches.length === 1 ? matches[0] : undefined
}

export function validMediaChoice(catalog: MediaCatalog, choice: MediaChoice) {
  const selected = selectedMediaFormat(catalog, choice)
  if (catalog.formats) {
    if (!selected || (selected.kind === 'audio' && choice.subtitles.length))
      return false
  } else if (
    choice.formatKey ||
    (choice.height === null
      ? catalog.defaultAvailable === false
      : !catalog.heights.includes(choice.height))
  )
    return false
  const tracks = new Set(catalog.subtitles.map((t) => t.key))
  return (
    new Set(choice.subtitles).size === choice.subtitles.length &&
    choice.subtitles.every((key) => tracks.has(key))
  )
}
