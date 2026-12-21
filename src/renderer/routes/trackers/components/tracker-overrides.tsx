import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { saveSettings } from '@renderer/lib/settings-save'
import { transport } from '@renderer/lib/transport'
import { Queries } from '@shared/protocol/queries'
import { trackerOverridesSchema } from '@shared/schemas/tracker-settings'
import type { AppSettings } from '@shared/types/settings'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

const lines = (input: string) => [
  ...new Set(
    input
      .split(/\r?\n/)
      .map((v) => v.trim())
      .filter(Boolean)
  ),
]
export function TrackerOverrides({
  onSaved,
}: {
  onSaved: (pins: string[]) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<{
    pinned: string
    excluded: string
  } | null>(null)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setDraft(null)
    setFailed(false)
    void transport
      .invoke(Queries.GetSettings)
      .then((data) => {
        if (cancelled) return
        const { tracker } = data as AppSettings
        setDraft({
          pinned: (tracker.pinned ?? []).join('\n'),
          excluded: (tracker.excluded ?? []).join('\n'),
        })
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [open])
  const pinned = lines(draft?.pinned ?? '')
  const excluded = lines(draft?.excluded ?? '')
  const valid =
    trackerOverridesSchema.safeParse(pinned).success &&
    trackerOverridesSchema.safeParse(excluded).success &&
    !pinned.some((url) =>
      excluded.some((other) => new URL(url).href === new URL(other).href)
    )
  const apply = async () => {
    if (!draft || !valid || saving) return
    setSaving(true)
    try {
      const result = await saveSettings({ tracker: { pinned, excluded } })
      if (result.saved) {
        onSaved(pinned)
        setOpen(false)
      } else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) setOpen(next)
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        {t('trackers.discovery.custom')}
      </DialogTrigger>
      <DialogContent className="flex max-h-[88svh] flex-col gap-0 p-0 sm:max-w-lg">
        <DialogHeader className="shrink-0 gap-2 px-5 pt-5 pe-10 pb-4">
          <DialogTitle>{t('trackers.discovery.custom')}</DialogTitle>
          <DialogDescription className="text-xs leading-5">
            {t('trackers.discovery.publicScope')}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-auto px-5 pb-5">
          {!draft && !failed && (
            <Skeleton
              className="h-44 rounded-lg"
              aria-label={t('common.loading')}
            />
          )}
          {draft &&
            (['pinned', 'excluded'] as const).map((key) => {
              const isPin = key === 'pinned'
              const id = `tracker-${key}`
              return (
                <div key={key} className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label htmlFor={id} className="text-sm font-medium">
                      {t(
                        isPin
                          ? 'trackers.discovery.pinned'
                          : 'trackers.discovery.excluded'
                      )}
                    </label>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {isPin ? pinned.length : excluded.length} / 64
                    </span>
                  </div>
                  <Textarea
                    id={id}
                    dir="ltr"
                    spellCheck={false}
                    placeholder={
                      isPin
                        ? 'http://127.0.0.1:8787/announce'
                        : 'udp://tracker.example.org:6969/announce'
                    }
                    disabled={saving}
                    value={draft[key]}
                    aria-invalid={!valid}
                    onChange={(e) => {
                      setFailed(false)
                      setDraft({ ...draft, [key]: e.target.value })
                    }}
                    className="min-h-24 max-h-36 resize-none bg-background font-mono text-xs leading-6 shadow-none md:text-xs"
                  />
                </div>
              )
            })}
          {(!valid || failed) && (
            <p role="alert" className="text-xs text-destructive">
              {t(
                failed
                  ? 'trackers.discovery.conflict'
                  : 'trackers.discovery.invalid'
              )}
            </p>
          )}
        </div>
        <DialogFooter className="shrink-0 border-t px-5 py-3">
          <Button
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={() => setOpen(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            disabled={!draft || !valid || saving}
            onClick={apply}
          >
            {saving && <Spinner />}
            {t('common.apply')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
