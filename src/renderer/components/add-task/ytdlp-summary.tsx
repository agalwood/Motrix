import type { YtdlpSearchResult } from '@shared/schemas/ytdlp'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'

type Done = Extract<YtdlpSearchResult, { ok: true }>

// Only a wide picture is kept (16:9 is 1.78, 4:3 is 1.33). A tall or square
// picture is dropped, even if the site sent one.
const MIN_RATIO = 1.3
const MAX_RATIO = 2.5

export function YtdlpSummary({
  data,
  subtitles,
}: {
  data: Done
  /** The subtitle dropdown. Missing when the video has no subtitles. */
  subtitles?: ReactNode
}) {
  const [rejected, setRejected] = useState(false)
  const [twoLines, setTwoLines] = useState(false)
  const titleRef = useRef<HTMLParagraphElement>(null)
  const picture = rejected ? undefined : data.thumbnail
  // With a picture, the duration is on the picture, so the info row skips it.
  const info = picture ? (data.shortDetails ?? data.details) : data.details

  // A title on 2 lines puts the subtitle box at the right end of the info row.
  // A title on 1 line puts it under the info row.
  useLayoutEffect(() => {
    const el = titleRef.current
    if (!el) return
    const check = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight)
      setTwoLines(lineHeight > 0 && el.clientHeight > lineHeight * 1.5)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const boxInRow = Boolean(picture && subtitles && twoLines)
  const boxBelow = Boolean(picture && subtitles && !twoLines)
  return (
    <div className="flex flex-col gap-2">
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
            ref={titleRef}
            className="line-clamp-2 break-words text-sm font-semibold text-foreground"
            title={data.title}
            data-testid="ytdlp-title"
          >
            {data.title}
          </p>
          {(info || boxInRow) && (
            <div className="flex flex-wrap items-center gap-x-3">
              {info && (
                <p
                  className="min-w-0 break-words text-xs text-muted-foreground"
                  data-testid="ytdlp-details"
                >
                  {info}
                </p>
              )}
              {boxInRow && <div className="-my-1 shrink-0">{subtitles}</div>}
            </div>
          )}
          {boxBelow && <div className="-ms-1">{subtitles}</div>}
        </div>
      </div>
      {!picture && subtitles && (
        <div className="flex ps-[9px]" data-testid="ytdlp-subtitles">
          {subtitles}
        </div>
      )}
    </div>
  )
}
