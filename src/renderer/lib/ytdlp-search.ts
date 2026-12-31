import { transport } from '@renderer/lib/transport'
import { Commands } from '@shared/protocol/commands'
import type { YtdlpSearchResult } from '@shared/schemas/ytdlp'

/** Asks the main process to search a link with yt-dlp. */
export async function searchYtdlp(url: string): Promise<YtdlpSearchResult> {
  return (await transport.invoke(Commands.YtdlpSearch, {
    url,
  })) as YtdlpSearchResult
}
