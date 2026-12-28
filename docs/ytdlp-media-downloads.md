# yt-dlp media downloads

Motrix can use [yt-dlp](https://github.com/yt-dlp/yt-dlp) to turn a link from a
video site (YouTube, Vimeo, bilibili and hundreds more) into real stream URLs,
which Motrix then downloads with its own engine. When FFmpeg is configured,
separate video and audio streams are muxed into a single file automatically.

## Requirements

- A Motrix build that includes this feature.
- A yt-dlp executable installed through Motrix, on your `PATH`, or at a path you select in Settings.
- Motrix includes a QuickJS helper for YouTube player scripts. A separate Deno installation is usually unnecessary. If the helper cannot start, yt-dlp can use Deno when it is available on its `PATH`.
- FFmpeg is optional. Motrix uses it to merge separate tracks. Without it, **Automatic** selects a single media file offered by the site.

## Enable and configure

Open **Settings → Integration → Media tools** and turn on **Media downloads**. Motrix shows the detected yt-dlp version beside the tool name. Open **Advanced options** to check the executable path.

![The yt-dlp card with quality and subtitle selection enabled](../screenshots/motrix-ytdlp-options-en-light.png)

The desktop installer supports x64 and arm64 builds of Windows, Linux and macOS. The Mac App Store edition does not offer in-app installation. Where supported, choose **Install yt-dlp**, then **Install**. Motrix downloads the release chosen for your version of Motrix from yt-dlp’s official GitHub page, checks the file, and installs it in the Motrix tools folder. You can follow the progress or cancel while it downloads. When installation finishes, Motrix checks the installed version. If the installation fails, choose **Retry**. For a manual installation, **Download yt-dlp manually** opens the official releases page. The **yt-dlp manual** links to the upstream documentation.

To install yt-dlp or FFmpeg through a proxy, enable the proxy in **Settings → Network → Proxy**, select **App updates and tool installation**, and save. Resolving video pages and downloading media use the separate download scope. A proxy entered for a video task applies to extraction and both media tracks. Use an HTTP task proxy without credentials or bypass rules.

On macOS, Motrix installs the official Python package (`yt-dlp` zipapp). It needs an existing CPython 3.11 or later. If Motrix cannot find a compatible interpreter, install CPython and try again, or select a working yt-dlp executable under **Advanced options**. The Windows and Linux installers use standalone executables. [Upstream Python requirement](https://github.com/yt-dlp/yt-dlp/blob/2026.11.23/pyproject.toml#L16)

The yt-dlp card controls link detection and format selection.

- Open **Advanced options** to set the **yt-dlp path**. Browse for an executable or enter its path. Motrix checks this path first, followed by `MOTRIX_YT_DLP_PATH`, the copy installed by Motrix, your `PATH` and standard install locations. On macOS a Homebrew installation might be at `/opt/homebrew/bin/yt-dlp`.
- **Automatically detect media links** is on by default when media downloads are enabled. Turn it off to choose which pages to analyze in **New Task → Links**. You can always start an analysis in **Media → Analyze**.
- **Download format** controls which tracks Motrix downloads from a pasted video page.

  - **Automatic** (default) selects tracks based on the available streams and whether FFmpeg is available.
  - **Up to 4K (2160p)**, **Up to 1080p** and **Up to 720p** set the maximum video height. Motrix selects the best available video at or below that height. Without FFmpeg, only single files that need no merging are eligible.
  - **Best single file** downloads the best single media file the site provides, without merging tracks.
  - **Audio only** requires a separate audio track and saves it in its original format. For example, an Opus track stays Opus.
  - **Custom expression** accepts a yt-dlp `-f` expression.

Click **Save** to apply your changes. After a manual installation, choose **Re-detect yt-dlp**. If you changed the executable path, save it first.

## Choose formats in Media

Open **Media → Analyze** in the sidebar. Choose **Paste** or drop a page link into the panel. The button changes to **Analyze**. Motrix only reads the page when you press Enter or click **Analyze**.

![Link field and drop area in Media → Analyze](../screenshots/motrix-media-input-en-light.png)

Available formats appear below the link field. If the extractor is unavailable, open **Media tools** to check the setup. In the Web UI the tools run on the server.

![Choosing two video qualities on the Media → Analyze page](../screenshots/motrix-media-downloads-en-light.png)

- Select one or more rows across **Video** and **Audio**. Each selected row creates a separate file. Switching lists keeps your selection. Sizes marked **≈** are estimates.
- Choose subtitles in the media summary to save them alongside each selected video. Audio rows keep their original format.
- **Download now** uses your default folder. **Download to…** opens New Task with the selected formats, where you can change the folder, file naming and task proxy before confirming. Cancelling the dialog creates no tasks.
- Track progress in **Downloads**. Motrix checks the selected streams again when starting a task. If a format disappears, analyze the page again and choose another row.

Media and New Task share the same format selection and download logic. With FFmpeg, Motrix can merge separate tracks and process supported on-demand HLS and DASH segments. Live streams and DRM-protected media are excluded. Use **New Task → Links** for direct file URLs.

### If analysis fails

- If yt-dlp is missing, disabled or incompatible, choose **Open settings** to check the installation and enable media downloads. On the Web UI, install or update yt-dlp on the server. Use **Refresh** to check again.
- Without a working FFmpeg installation, you can still download single files. Use the FFmpeg warning beside the format list to open its settings. After configuring it, analyze the link again to see formats that require merging.
- For an unsupported page, the error notification links to settings and leaves the URL ready to edit. For a timeout or proxy error, check **Network settings** and choose **Retry**. For a direct file URL, choose **New task**.

## Quality and subtitles in New Task

Paste a page link in **New Task → Links**. With automatic detection on, recognized pages show a preview after a short pause. For other pages or when detection is off, choose **Analyze media**. When pasting several links, choose which pages to analyze. Direct file links remain regular downloads. Editing or removing a link cancels its previous preview. Previews do not create tasks or start a timer.

Turn on **Choose quality and subtitles before downloading** in the yt-dlp card to show these controls in every preview. Otherwise, click the summary under the title to change the selection for this download. If yt-dlp needs setup, choose **Open settings**. On Server, install yt-dlp on the server or in its container.

![The Open settings action shown below a video link when media downloads are off](../screenshots/motrix-web-video-setup-en-light.png)

For a batch, paste one link per line and use the video title to switch previews. **Download** submits the individual choices. The menu beside it can use defaults for the other videos. **Choose later** saves the videos as waiting tasks, preserves the selected settings and leaves ordinary file links in the form. Click a waiting task’s status to finish choosing. The optional 60-second timeout applies only to submitted tasks awaiting a choice. Choose later pauses it.

Subtitle selection supports search and multiple languages. Subtitles are saved beside the video. A failed subtitle can be retried from the task details, and deleting the task with its files removes subtitles created by that download.

## What happens when you download

1. You paste or drop a link into Motrix (or send one from the browser
   extension).
2. For a media task, Motrix checks the chosen format against the original page and obtains fresh stream URLs.
3. If the chosen format uses separate video and audio tracks, Motrix downloads both in parallel and merges them into an MP4 or MKV file with FFmpeg. A single file or an audio-only track downloads directly.
   If you enter a filename for a single-stream download, Motrix uses that name.

## Retry or download again

When secure storage is available, Motrix saves the original page link and media choices in an encrypted record tied to the task and its owner.

- **Retry** on a failed task refreshes the stream URLs and keeps the same task. Motrix can reuse verified segments. If a format or subtitle is no longer available, choose another one.
- **Re-download** on a completed media task opens the page in **Media → Analyze**. Confirm the formats to create a new task.
- If the original link is unavailable, paste it into **Media → Analyze** again.

## Grabbing videos from a web page (browser extension)

The companion browser extension maintained in [motrixapp/motrix-extension](https://github.com/motrixapp/motrix-extension)
(see PR [motrixapp/motrix-extension#56](https://github.com/motrixapp/motrix-extension/pull/56))
includes a media sniffer and an in-page grab overlay:

1. Clone or install the extension from [motrixapp/motrix-extension](https://github.com/motrixapp/motrix-extension).
2. Load the built extension in Chrome, Edge, or Firefox, then pair it with the
   desktop app from the extension popup.
3. Play a video on any page. When the sniffer detects it, click the grab
   button the extension overlays on the page (or open the popup for the full
   list).
4. Choose an item to send it to Motrix. Direct streams download immediately;
   HLS/DASH pages and watch-page URLs are resolved server-side, using yt-dlp
   when enabled, exactly like a pasted link.
5. When yt-dlp is enabled, click **Show qualities** to query the
   page's available public formats: a **Video** section with one row per resolution (e.g. `1080p`,
   `720p`) and an **Audio** section with an **MP3** row when FFmpeg is
   configured and the page offers a downloadable audio track. Motrix uses the selected height
   when available, then the highest available height below it. At the same height it prefers MP4.
   Picking **MP3** downloads the best audio stream and converts it to a
   `.mp3` file. Opening a page or playing a video does not query the desktop.
   Ordinary sniffed items keep their own rows alongside the picker.

The overlay only runs in the top frame of `http(s)` pages and shows a thin
label (filename or resolution) — page code never sees the stored stream URL or
cookies.

## Privacy and compatibility

Format discovery requires a paired, ready desktop advertising MDXP 0.9.0's
`mediaFormats` capability. Older desktops keep the existing download flow.
Remote desktops also require the existing data-sharing consent for that
specific endpoint and authenticated instance. Changing the page, connection,
or consent invalidates the query and its offered qualities.

The quality picker queries and downloads public media without collecting
browser cookies. Credential-bearing format queries are unavailable because
yt-dlp cannot enforce the protocol's host-only cookie isolation. Existing
site-plugin downloads retain their original credential permissions. Pairing
and permission policies are unchanged.

The extractor ignores ambient yt-dlp configuration, cookie stores, plugins,
remote components, cache, and environment proxy settings. It uses only the
app's download proxy setting; authenticated proxies and proxies with configured bypass rules are currently
unsupported. Extraction is refused instead of exposing credentials, ignoring
your routing rules, or silently connecting directly.

## Troubleshooting

- **A YouTube video page reports an extraction error** — check that Motrix detects yt-dlp,
  confirm the video plays publicly, and retry. The error is reported before a file is created.
- **A YouTube link downloaded a webpage named `watch`.** Turn on **Media downloads** and **Automatically detect media links**, or use **Analyze media** on the original link in New Task.
- **I expected a merge task.** Check that **Download format** is set to **Automatic** and that Motrix detects FFmpeg under **Settings → Integration → Media tools**. A video that already includes audio downloads as a single file.
- **yt-dlp version errors** — the in-app installer uses the version pinned by your Motrix release. If you need a newer extractor, download it from the official yt-dlp releases page and select its executable under **Advanced options**.
- **The overlay shows no quality rows** — the desktop app could not list the
  page (yt-dlp disabled, missing, or the site is not allowed). The overlay then
  falls back to the sniffed items and the this-page row; check the yt-dlp
  settings and that the app is connected.
