# Download queues and scheduling

[简体中文](download-queues.zh-CN.md)

A queue runs its downloads in order, a few at a time, and optionally only
during the hours you choose. Open **Queues** in the sidebar.

## Queues

- There is always a **Main queue**. It can be renamed but not deleted.
- **New queue** creates another one. Deleting a queue keeps its downloads in
  their current state; they just stop being managed.
- A download belongs to at most one queue. Add it from the **New Task** dialog
  (**Queue**, where you can also create a queue) or from a download's context
  menu (**Add to queue**, **Move to queue**, **Remove from queue**).
- The default in the New Task dialog is **No queue**: the download starts at
  once, as before.
- Reorder downloads by dragging them or with the up and down buttons.
- **Start** runs a queue now, even outside its schedule; the next scheduled stop
  still applies. **Pause** stops it until you press **Start**.
- A disabled queue does not run and ignores its schedule.

Magnet links that ask you to choose files, and video (media) downloads, cannot
be queued.

## Simultaneous downloads

Each queue has its own limit: 1, 2, 3, 5, 10 or any whole number up to 200
(3 by default). The global **maximum concurrent downloads** setting still
applies to everything, so the lower of the two wins. Motrix never changes the
global setting.

When a download completes, fails, is removed or is paused, the next one in the
queue starts. Seeding torrents do not take a slot.

While a queue is running its limit is enforced: if you resume an extra download
by hand, the one lowest in the queue is paused. A download you pause stays
paused until you resume it. A download you resume while its queue is closed runs
on your say-so, outside the limit.

## Schedules

Edit a queue, switch on **Run on a schedule**, and choose:

- **Weekly**: any set of weekdays (all seven for a daily schedule), or
- **One time**: a single date,

then a start time and a stop time. A stop time earlier than the start time means
the following day, so 23:00–07:00 runs overnight. The day selection refers to
the day the period starts.

Each queue has one schedule. Schedules of different queues are independent and
may overlap; each queue keeps its own limit, within the global one.

**At the start time** the queue starts its downloads in order. **At the stop
time** it pauses the downloads it started; progress is kept and they continue at
the next start. Downloads that are not in the queue are not touched. Changing or
removing a schedule takes effect immediately.

### When Motrix is closed or the computer is asleep

Schedules only work while Motrix is running (the tray or menu bar counts). It
does not wake the computer or launch itself.

- Opened or woken **during** a scheduled period, the queue starts.
- Opened or woken **after** the period, nothing starts; the queue waits for the
  next one.
- A missed one-time schedule does not run later.

### Time

Times are local time, read from the operating system clock, and are
re-evaluated every few seconds, so starting and stopping can lag by about five
seconds, and a changed clock is followed. When daylight saving time skips an
hour, a time inside the gap takes effect an hour later; a repeated hour counts
the first time only. After changing the computer's time zone, restart Motrix.

## Poor connections

Interrupted transfers are retried by the download engine and resume where the
server supports it. A download that the engine gives up on is marked failed and
is not retried automatically; the queue moves on to the next one. During a long
outage this can mark several queued downloads failed. Choose
**Retry** on them; they keep their place in the queue.

## Other limitations

- A paused queued download that something else resumes through the engine's RPC
  interface is not tracked, and one paused that way may be resumed again.
- Right after a restart, the engine may briefly run downloads it restored before
  the queue applies its rules.

## Design notes

- Queued downloads are ordinary tasks. The queue manager
  (`src/core/queue`) only pauses and resumes them through the same actions as
  the user interface, and is shared by the desktop app and the server.
- State is stored in `download-queues.json` in the data directory, not in the
  task database, so an older Motrix can still open the profile. Older versions
  ignore the file; queued downloads simply remain paused there.
- Each pass derives what to do from the clock and the current task states, so a
  missed timer or a restart needs no replay.
