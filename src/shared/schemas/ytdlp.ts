import { z } from 'zod'
export const ytdlpSearchRequestSchema = z
  .object({ url: z.string().min(1).max(4096) })
  .strict()

export interface YtdlpRow {
  /** Same id in the mp4 and webm lists: 'v-1080', 'v-best', 'a-opus', 'a-mp3'. */
  id: string
  kind: 'video' | 'audio'
  height: number | null
  codec: string
  size: number | null
  sizeExact: boolean
}

export type YtdlpSearchResult =
  | {
      ok: true
      /** Key for the stream links the main process keeps. */
      searchId: string
      title: string
      details?: string
      /** Small picture as a data: link. Only for sites with wide thumbnails. */
      thumbnail?: string
      /** Duration text such as "33:33", drawn on the picture. */
      duration?: string
      /** Same as details, without the duration. Used beside the picture. */
      shortDetails?: string
      youtube: boolean
      mp4: YtdlpRow[]
      webm: YtdlpRow[]
      audio: YtdlpRow[]
    }
  | {
      ok: false
      reason:
        | 'no-path'
        | 'not-found'
        | 'bad-url'
        | 'proxy'
        | 'timeout'
        | 'failed'
      message?: string
    }
