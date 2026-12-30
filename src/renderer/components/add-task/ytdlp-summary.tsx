import type { YtdlpSearchResult } from '@shared/schemas/ytdlp'
import { useState } from 'react'

type Done = Extract<YtdlpSearchResult, { ok: true }>

// Only a wide picture is kept (16:9 is 1.78, 4:3 is 1.33). A tall or square
// picture is dropped, even if the site sent one.
const MIN_RATIO = 1.3
const MAX_RATIO = 2.5

export function YtdlpSummary({ data }: { data: Done }) {
  const [rejected, setRejected] = useState(false)
  const picture = rejected ? undefined : data.thumbnail
  // With a picture, the duration is on the picture, so the info row skips it.
  const info = picture ? (data.shortDetails ?? data.details) : data.details

  return (
    <div className="flex items-start gap-3">
      {picture && (
        <div className="relative ms-[9px] aspect-video w-32 shrink-0 overflow-hidden rounded-md bg-muted">
          <img
            src={picture}
            alt=""
            draggable={false}
            className="size-full object-cover"
            onLoad={(e) => {
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget
              const ratio = h > 0 ? w / h : 0
              if (ratio < MIN_RATIO || ratio > MAX_RATIO) setRejected(true)
            }}
            onError={() => setRejected(true)}
          />
          {data.duration && (
            <span className="absolute bottom-1 end-1 rounded bg-black/75 px-1 text-[10px] font-medium leading-4 text-white">
              {data.duration}
            </span>
          )}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p
          className="line-clamp-2 break-words text-sm font-semibold text-foreground"
          title={data.title}
          data-testid="ytdlp-title"
        >
          {data.title}
        </p>
        {info && (
          <p
            className="min-w-0 break-words text-xs text-muted-foreground"
            data-testid="ytdlp-details"
          >
            {info}
          </p>
        )}
      </div>
    </div>
  )
}
