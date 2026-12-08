export type { GeoIPSettings, GeoIPSource } from '@shared/schemas/geoip-settings'

export interface CountryRef {
  /** ISO-3166-1 alpha-2 (e.g. 'US', 'CN'). */
  code: string
  /** Localized country name resolved on the renderer via Intl.DisplayNames. */
  name: string
}

export interface GeoIPStatus {
  enabled: boolean
  /** True when the on-disk mmdb file exists. */
  hasDatabase: boolean
  /** True when the in-memory mmdb-lib reader has the file open. */
  loaded: boolean
  lastUpdatedAt: number
  databaseVersion: string
  sizeBytes: number
  isDownloading: boolean
  /** Last download error message; cleared on the next successful update. */
  lastError: string | null
}

export interface DownloadProgress {
  bytesReceived: number
  /** -1 when Content-Length is unknown. */
  bytesTotal: number
  /** 0..1 when total is known, otherwise -1. */
  percent: number
}
