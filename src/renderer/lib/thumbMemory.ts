type CacheEntry = { url: string; frames?: string[] }

const memoryCache = new Map<string, CacheEntry>()
const decodedUrls = new Set<string>()
const MAX_CACHE = 2000
/** media URL → blob URL, so a remount does not read the thumb file again. */
const blobByMediaUrl = new Map<string, string>()
const mediaUrlByBlob = new Map<string, string>()
const blobRefs = new Map<string, number>()
const blobInflight = new Map<string, Promise<string>>()

export type ThumbMemoryEntry = CacheEntry

/** Listing and main can disagree on `/` vs `\\`; rev maps must use one key. */
export function thumbPathKey(filePath: string): string {
  return filePath.replace(/\//g, '\\').toLowerCase()
}

export function thumbMemoryKey(
  path: string,
  mtimeMs: number,
  size: number,
  videoThumbRev: number,
  imageThumbRev: number
): string {
  return `${thumbPathKey(path)}|${mtimeMs}|${size}|${videoThumbRev}|${imageThumbRev}`
}

function canMakeBlobUrl(): boolean {
  return typeof fetch === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
}

function retainBlob(blobUrl: string): void {
  if (!blobUrl.startsWith('blob:')) return
  blobRefs.set(blobUrl, (blobRefs.get(blobUrl) ?? 0) + 1)
}

function releaseBlob(blobUrl: string): void {
  if (!blobUrl.startsWith('blob:')) return
  const next = (blobRefs.get(blobUrl) ?? 1) - 1
  if (next > 0) {
    blobRefs.set(blobUrl, next)
    return
  }
  blobRefs.delete(blobUrl)
  const media = mediaUrlByBlob.get(blobUrl)
  if (media) {
    if (blobByMediaUrl.get(media) === blobUrl) blobByMediaUrl.delete(media)
    mediaUrlByBlob.delete(blobUrl)
  }
  URL.revokeObjectURL(blobUrl)
}

function releaseEntry(entry: CacheEntry | undefined): void {
  if (!entry) return
  decodedUrls.delete(entry.url)
  releaseBlob(entry.url)
  if (entry.frames) {
    for (const u of entry.frames) {
      decodedUrls.delete(u)
      releaseBlob(u)
    }
  }
}

function retainEntry(entry: CacheEntry): void {
  retainBlob(entry.url)
  if (entry.frames) for (const u of entry.frames) retainBlob(u)
}

async function blobUrlFor(mediaUrl: string): Promise<string> {
  if (mediaUrl.startsWith('blob:') || mediaUrl.startsWith('data:')) return mediaUrl
  const cached = blobByMediaUrl.get(mediaUrl)
  if (cached) return cached
  if (!canMakeBlobUrl()) return mediaUrl
  let pending = blobInflight.get(mediaUrl)
  if (!pending) {
    pending = fetch(mediaUrl)
      .then((res) => {
        if (!res.ok) throw new Error('thumb fetch failed')
        return res.blob()
      })
      .then((blob) => {
        const blobUrl = URL.createObjectURL(blob)
        blobByMediaUrl.set(mediaUrl, blobUrl)
        mediaUrlByBlob.set(blobUrl, mediaUrl)
        return blobUrl
      })
      .catch(() => mediaUrl)
      .finally(() => {
        blobInflight.delete(mediaUrl)
      })
    blobInflight.set(mediaUrl, pending)
  }
  return pending
}

const rememberInflight = new Map<string, Promise<ThumbMemoryEntry>>()

/**
 * Keep the thumb bytes in a blob URL. Later `<img>` mounts paint from memory
 * instead of re-reading the thumbnail file through the media protocol.
 */
export function rememberThumb(key: string, entry: ThumbMemoryEntry): Promise<ThumbMemoryEntry> {
  const cached = memoryCache.get(key)
  if (cached) {
    getThumbMemory(key)
    return Promise.resolve(cached)
  }
  const pending = rememberInflight.get(key)
  if (pending) return pending
  const job = (async (): Promise<ThumbMemoryEntry> => {
    const url = await blobUrlFor(entry.url)
    let frames = entry.frames
    if (frames && frames.length > 1) frames = await Promise.all(frames.map((u) => blobUrlFor(u)))
    const next: ThumbMemoryEntry = {
      url: frames && frames.length > 1 ? (frames[0] ?? url) : url,
      frames: frames && frames.length > 1 ? frames : undefined
    }
    const again = memoryCache.get(key)
    if (again) {
      getThumbMemory(key)
      return again
    }
    setThumbMemory(key, next)
    return next
  })().finally(() => {
    rememberInflight.delete(key)
  })
  rememberInflight.set(key, job)
  return job
}

export function getThumbMemory(key: string): ThumbMemoryEntry | undefined {
  const hit = memoryCache.get(key)
  if (!hit) return undefined
  // LRU touch — Map insertion order
  memoryCache.delete(key)
  memoryCache.set(key, hit)
  return hit
}

export function setThumbMemory(key: string, entry: ThumbMemoryEntry): void {
  const prev = memoryCache.get(key)
  if (prev) {
    memoryCache.delete(key)
    if (prev !== entry) releaseEntry(prev)
  }
  retainEntry(entry)
  memoryCache.set(key, entry)
  while (memoryCache.size > MAX_CACHE) {
    const oldest = memoryCache.keys().next().value
    if (oldest === undefined) break
    const evicted = memoryCache.get(oldest)
    memoryCache.delete(oldest)
    releaseEntry(evicted)
  }
}

export function markThumbDecoded(url: string): void {
  decodedUrls.add(url)
}

export function isThumbDecoded(url: string): boolean {
  return decodedUrls.has(url)
}

/** Drop cached thumbs for this file so the next request hits main (ADS tip). */
export function invalidateThumbMemory(filePath: string): void {
  const prefix = thumbPathKey(filePath) + '|'
  for (const k of [...memoryCache.keys()]) {
    if (k.startsWith(prefix)) {
      const evicted = memoryCache.get(k)
      memoryCache.delete(k)
      releaseEntry(evicted)
    }
  }
}

/** Drop cached thumbs for many files in one pass. */
export function invalidateThumbMemoryMany(filePaths: string[]): void {
  if (filePaths.length === 0) return
  if (filePaths.length === 1) {
    invalidateThumbMemory(filePaths[0]!)
    return
  }
  const prefixes = filePaths.map((p) => thumbPathKey(p) + '|')
  for (const k of [...memoryCache.keys()]) {
    if (prefixes.some((prefix) => k.startsWith(prefix))) {
      const evicted = memoryCache.get(k)
      memoryCache.delete(k)
      releaseEntry(evicted)
    }
  }
}
