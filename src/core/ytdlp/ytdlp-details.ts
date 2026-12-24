// Ported from cli.js: site name from the link, and the duration text.
const PLATFORMS: Array<{ hosts: string[]; label: string }> = [
  // A sub-site (m., www., player., mobile. ...) already matches its main
  // host, so only the main host is listed. Short-link hosts are listed too.
  { hosts: ['youtube.com', 'youtu.be', 'music.youtube.com'], label: 'YouTube' },
  { hosts: ['x.com', 'twitter.com'], label: 'X / Twitter' },
  { hosts: ['instagram.com', 'instagr.am'], label: 'Instagram' },
  { hosts: ['threads.net', 'threads.com'], label: 'Threads' },
  { hosts: ['tiktok.com'], label: 'TikTok' },
  { hosts: ['vimeo.com'], label: 'Vimeo' },
  { hosts: ['twitch.tv'], label: 'Twitch' },
  { hosts: ['reddit.com', 'v.redd.it'], label: 'Reddit' },
  { hosts: ['facebook.com', 'fb.watch'], label: 'Facebook' },

  // Video and streaming
  { hosts: ['dailymotion.com', 'dai.ly'], label: 'Dailymotion' },
  { hosts: ['rumble.com'], label: 'Rumble' },
  { hosts: ['bilibili.com', 'b23.tv'], label: 'Bilibili' },
  { hosts: ['odysee.com'], label: 'Odysee' },

  // Social media
  { hosts: ['pinterest.com', 'pin.it'], label: 'Pinterest' },
  { hosts: ['linkedin.com'], label: 'LinkedIn' },
  { hosts: ['vk.com', 'vkvideo.ru'], label: 'VK' },
  { hosts: ['streamable.com'], label: 'Streamable' },
  { hosts: ['imgur.com'], label: 'Imgur' },

  // Chinese platforms
  { hosts: ['douyin.com', 'iesdouyin.com'], label: 'Douyin' },
  { hosts: ['xiaohongshu.com', 'xhslink.com'], label: 'Xiaohongshu' },
  { hosts: ['weibo.com'], label: 'Weibo' },
  { hosts: ['youku.com'], label: 'Youku' },

  // Indian platforms
  { hosts: ['hungama.com'], label: 'Hungama' },
  { hosts: ['dangalplay.com'], label: 'Dangal Play' },
  { hosts: ['sonyliv.com'], label: 'SonyLIV' },
  { hosts: ['hotstar.com'], label: 'JioHotstar' },

  // Audio and podcasts
  { hosts: ['soundcloud.com'], label: 'SoundCloud' },
  { hosts: ['bandcamp.com'], label: 'Bandcamp' },
  { hosts: ['mixcloud.com'], label: 'Mixcloud' },
  { hosts: ['audiomack.com'], label: 'Audiomack' },
  { hosts: ['spreaker.com'], label: 'Spreaker' },

  // Live streaming
  { hosts: ['kick.com'], label: 'Kick' },

  // News, public media and archives
  { hosts: ['bbc.co.uk', 'bbc.com'], label: 'BBC' },
  { hosts: ['npr.org'], label: 'NPR' },
  { hosts: ['arte.tv'], label: 'ARTE' },
  { hosts: ['france.tv'], label: 'France.tv' },
  { hosts: ['nhk.or.jp', 'nhkworld.jp'], label: 'NHK' },
  { hosts: ['archive.org'], label: 'Internet Archive' },

  // Regional video platforms
  { hosts: ['nicovideo.jp', 'nico.ms'], label: 'Niconico' },
  { hosts: ['ok.ru', 'odnoklassniki.ru'], label: 'OK.ru' },
  { hosts: ['rutube.ru'], label: 'Rutube' },

  // Education and embeds
  { hosts: ['ted.com'], label: 'TED' },
  { hosts: ['khanacademy.org'], label: 'Khan Academy' },
  { hosts: ['ocw.mit.edu'], label: 'MIT OpenCourseWare' },
  { hosts: ['jwplayer.com', 'jwplatform.com'], label: 'JW Player' },
  { hosts: ['wistia.com', 'wi.st'], label: 'Wistia' },
  { hosts: ['loom.com'], label: 'Loom' },
]

export function detectPlatformLabel(url: string): string {
  let hostname: string
  try {
    hostname = new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
  for (const { hosts, label } of PLATFORMS) {
    if (hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`))) {
      return label
    }
  }
  return hostname
}

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return ''
  }
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

export function buildDetails(input: {
  url: string
  durationSec?: number
  uploader: string
}): string {
  return [
    detectPlatformLabel(input.url),
    formatDuration(input.durationSec),
    input.uploader,
  ]
    .filter(Boolean)
    .join('\u00A0\u00A0·\u00A0\u00A0')
}
