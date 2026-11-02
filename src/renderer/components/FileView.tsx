import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type WheelEvent
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { DirEntry } from '@shared/schemas/fs'
import { isThumbnailViewMode, type SortKey } from '@shared/schemas/session'
import type { DetailsColumnId } from '@shared/schemas/settings'
import {
  COLUMN_GROUP_LABELS,
  COLUMN_GROUP_ORDER,
  DETAILS_COLUMN_IDS,
  adsFieldColumnId,
  adsFieldDisplayLabel,
  adsFieldNamesFromColumnIds,
  columnMeta,
  filterDirectoryMetaFetchColumns,
  filterFileMetaFetchColumns,
  isAdsFieldColumnId,
  isFolderStatsColumnId,
  streamValueMenuCandidateNames,
  metaColumnId,
  parseAdsFieldColumnName,
  type EntryColumnValues
} from '@shared/schemas/columns'
import { ADS_LIST_NAMES_MANY_MAX_PATHS } from '@shared/schemas/ads'
import {
  noteChecklistPlainText,
  parseNoteChecklistColumn
} from '@shared/noteSearch'
import { resolveFolderViewForTab } from '@shared/folderViews'
import {
  allUserMetadataFields,
  DEFAULT_ICON_TAG_NAME,
  fieldById,
  formatBooleanFieldValue,
  formatIconTagsColumnValue,
  iconTagOptionColor,
  optionById,
  parseIconTagsColumnValue,
  parseMetaColumnFieldId
} from '@shared/schemas/userMetadata'
import { resolveMetadataSet } from '@shared/userMetadataBindings'
import { normalizeIconPack } from '@shared/schemas/iconPack'
import { packIconElement } from '../lib/iconPacks'
import { useAppStore, sortEntries, dropOperation } from '../store/appStore'
import { samePath, isUnderPath, parentOf, basename } from '../lib/paths'
import { compareNames, nameSortModeOf, type NameSortMode } from '@shared/fileNameCompare'
import { entrySizeSortBytes } from '../lib/sizeSort'
import { linkBaseDirForItem } from '../lib/userMetadataLink'
import { UserMetadataLinkCell } from './UserMetadataLinkCell'
import { UserMetadataIconTagsCell } from './UserMetadataIconTagsToggle'
import {
  UserMetadataBooleanCell,
  UserMetadataChoiceCell,
  UserMetadataDateCell,
  UserMetadataMultiChoiceCell,
  UserMetadataTextCell
} from './UserMetadataSimpleCells'
import { api, call, IpcError } from '../lib/ipc'
import { pathKey } from '@shared/paths'
import { virtualFolderOpenCwdPath } from '@shared/virtualFolder'
import {
  entryGitOverlay,
  gitStatusLabel,
  lookupGitForPath,
  type GitPathLookup
} from '../lib/gitUi'
import {
  beginRightDragGesture,
  getLiveRightDragSession,
  shouldSuppressContextMenu
} from '../lib/rightDrag'
import {
  beginLeftFileDragGesture,
  shouldSuppressClickAfterLeftDrag
} from '../lib/leftFileDrag'
import {
  cancelDoubleSingleClick,
  isNameLabelTarget,
  noteItemClick,
  handleLabelClickForRename
} from '../lib/doubleSingleClick'
import { FOLDER_STATS_STREAM_BY_COLUMN } from '@shared/folderStats'
import { formatBytes, formatDate, typeLabel } from '../lib/format'
import { isImageExt, isVideoExt } from '../lib/icons'
import { displayFileName } from '@shared/hideNameExtensions'
import { isExcludedByViewFilter } from '../lib/viewFilter'
import { detailsTableMinWidth } from '../lib/detailsTable'
import {
  buildEpisodeSortLookup,
  episodeIconLabel,
  episodeIconTitle,
  parseMediaRatingsColumnValue
} from '@shared/mediaMetadata'
import {
  formatMediaRatingCopyLine
} from '@shared/mediaRatings'
import { isExcludedByMediaLibrary, listingFoldersFirst } from '../lib/mediaLibrary'
import {
  isExcludedByUserMetadataFacets,
  userMetadataFacetsActive
} from '../lib/userMetadataFacets'
import { searchResultsToEntries } from '../lib/searchEntries'
import { recycleBinItemsToEntries } from '../lib/recycleBinEntries'
import { visibleIndexRange } from '@shared/visibleIndexRange'
import type { RecycleBinItem } from '@shared/schemas/recycle'
import { ThumbImage } from './ThumbImage'
import { MediaCardHoverActions } from './MediaCardHoverActions'
import {
  MediaMetadataGenresCell,
  MediaMetadataRatingsCell
} from './MediaMetadataRatingsCell'
import { ItemGlyph, lookupItemAds } from './ItemGlyph'
import { warmGenericFolderShellIcons, warmShellIcon } from './ShellIcon'
import { useItemAdsOverlays } from '../lib/useItemAdsOverlays'
import { useItemHighlight } from '../lib/useItemHighlight'
import { RenameInput } from './RenameInput'
import { noteFileViewScroll } from '../lib/fileViewScroll'

/** Cell-level selection/focus so large folders do not re-render every visible thumb on click. */
function FileItemHighlight({
  tabId,
  path,
  isActiveTab,
  children
}: {
  tabId: string
  path: string
  isActiveTab: boolean
  children: (h: { isSel: boolean; isFocus: boolean }) => ReactNode
}): JSX.Element {
  const h = useItemHighlight(tabId, path, isActiveTab)
  return <>{children(h)}</>
}

/** Stable when only `selected` or scroll offset changes — either one re-renders every visible thumb. */
function tabUiSig(tab: ReturnType<typeof useAppStore.getState>['tabs'][number] | undefined): string {
  if (!tab) return ''
  return [
    tab.path,
    tab.viewMode,
    tab.sort.key,
    tab.sort.dir,
    tab.rootPath ?? '',
    tab.search.active ? '1' : '0',
    tab.search.query,
    String(tab.search.results.length),
    tab.virtualFolderGroupStack.join('\0')
  ].join('\u0001')
}

/** Details columns only while browsing the Recycle Bin (not part of folder column layout). */
type RecycleDetailsColId = 'origin' | 'dateDeleted' | 'size' | 'type'
const RECYCLE_DETAILS_COLS: {
  id: RecycleDetailsColId
  label: string
  width: number
  numeric?: boolean
}[] = [
  { id: 'origin', label: 'Original location', width: 340 },
  { id: 'dateDeleted', label: 'Date deleted', width: 150 },
  { id: 'size', label: 'Size', width: 90, numeric: true },
  { id: 'type', label: 'Type', width: 120 }
]

const GRID_SPECS = {
  // Same cell footprint as Extra large; name row omitted when a content thumb is ready.
  extraLargeIconsNoName: { cellW: 260, cellH: 300, thumb: 248 },
  extraLargeIcons: { cellW: 260, cellH: 300, thumb: 240 },
  largeIcons: { cellW: 164, cellH: 200, thumb: 144 },
  mediumIcons: { cellW: 120, cellH: 148, thumb: 96 },
  smallIcons: { cellW: 88, cellH: 108, thumb: 64 }
} as const

type GridMode = keyof typeof GRID_SPECS

const EMPTY_META_BY_PATH: Record<string, EntryColumnValues> = {}

const SYNC_SORT_KEYS = new Set<SortKey>([
  'name',
  'manual',
  'folder',
  'mtime',
  'ctime',
  'size',
  'type',
  'ext'
])

function isEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/** Explorer-style typeahead: clear buffer after this idle gap. */
const TYPEAHEAD_MS = 750

function entryStartsWith(name: string, prefix: string): boolean {
  return name.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())
}

/** Next index after `from` (exclusive) matching prefix; wraps. `-1` if none. */
function findTypeaheadIndex(entries: DirEntry[], prefix: string, from: number): number {
  if (!prefix || entries.length === 0) return -1
  const start = from < 0 ? 0 : from + 1
  for (let i = 0; i < entries.length; i++) {
    const idx = (start + i) % entries.length
    if (entryStartsWith(entries[idx]!.name, prefix)) return idx
  }
  return -1
}

function recycleDetailCellValue(
  id: RecycleDetailsColId,
  e: DirEntry,
  item: RecycleBinItem | undefined
): string {
  switch (id) {
    case 'origin':
      return item?.deletedFrom || ''
    case 'dateDeleted':
      return formatDate(item?.dateDeletedMs ?? e.mtimeMs)
    case 'size':
      return e.kind === 'dir' ? '' : formatBytes(e.size)
    case 'type':
      return typeLabel(e.ext, e.kind === 'dir')
  }
}

function detailCellValue(
  id: DetailsColumnId,
  e: DirEntry,
  meta: EntryColumnValues | undefined,
  showFolderStatistics = true
): string {
  switch (id) {
    case 'folder':
      return parentOf(e.path) ?? ''
    case 'mtime':
      return formatDate(e.mtimeMs)
    case 'ctime':
      return e.birthtimeMs ? formatDate(e.birthtimeMs) : ''
    case 'type':
      return typeLabel(e.ext, e.kind === 'dir')
    case 'size':
      if (e.kind === 'dir') {
        if (!showFolderStatistics) return ''
        const raw = meta?.size
        if (raw && /^\d+$/.test(raw)) return formatBytes(Number(raw))
        return ''
      }
      return formatBytes(e.size)
    case 'ext':
      return e.ext
    default: {
      const raw = meta?.[id] ?? ''
      if (!raw) return ''
      if (id in FOLDER_STATS_STREAM_BY_COLUMN) {
        if (!showFolderStatistics) return ''
        const n = Number(raw)
        return Number.isFinite(n) ? n.toLocaleString() : raw
      }
      if (id === 'itemNoteTodos') return noteChecklistPlainText(parseNoteChecklistColumn(raw))
      if (id === 'mmRatings') {
        const lines = parseMediaRatingsColumnValue(raw)
          .map((r) => formatMediaRatingCopyLine(r))
          .filter((x): x is string => Boolean(x))
        return lines.join('  ·  ')
      }
      return raw
    }
  }
}

function renderChecklistCell(raw: string): ReactNode {
  const items = parseNoteChecklistColumn(raw)
  if (items.length === 0) return ''
  return (
    <span className="details-checklist">
      {items.map((it, i) => (
        <span key={`${i}:${it.text}`}>
          {i > 0 ? '; ' : null}
          <span className={it.done ? 'is-done' : undefined}>{it.text}</span>
        </span>
      ))}
    </span>
  )
}

function parseDurationSort(s: string): number {
  const parts = s.split(':').map((p) => Number(p))
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return NaN
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!
  return parts[0]! * 60 + parts[1]!
}

function compareColumnValues(
  id: DetailsColumnId,
  a: string,
  b: string,
  nameSort: NameSortMode
): number {
  if (!a && !b) return 0
  if (!a) return 1
  if (!b) return -1
  if (id === 'duration') {
    const na = parseDurationSort(a)
    const nb = parseDurationSort(b)
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb
  }
  if (columnMeta(id).numeric) {
    const na = Number(a.replace(/,/g, ''))
    const nb = Number(b.replace(/,/g, ''))
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb
  }
  return compareNames(a, b, nameSort)
}

type FileViewProps = {
  /** When set, bound to that tab’s listing (multi-pane). Default: active tab. */
  tabId?: string
}

export function FileView({ tabId: tabIdProp }: FileViewProps = {} as FileViewProps): JSX.Element {
  const activeTabIdStore = useAppStore((s) => s.activeTabId)
  const tabId = tabIdProp ?? activeTabIdStore
  const isFocusedSurface = tabId === activeTabIdStore
  const listing = useAppStore((s) => s.listingsByTabId[tabId] ?? s.listing)
  const settings = useAppStore((s) => s.settings)
  const userMetadataEnabled = settings.userMetadata?.enabled === true
  const mediaMetadataEnabled = settings.mediaMetadata?.enabled === true
  // Ignore selection-only tab updates (sig omits `selected`) so clicks do not
  // re-render every visible thumb — cells subscribe via FileItemHighlight.
  const tabSig = useAppStore((s) => tabUiSig(s.tabs.find((t) => t.id === tabId)))
  const tab = useMemo(
    () => useAppStore.getState().tabs.find((t) => t.id === tabId),
    // selection omitted from tabUiSig on purpose (per-cell highlight)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tabSig gates non-selection updates
    [tabId, tabSig]
  )
  const setSelectionRaw = useAppStore((s) => s.setSelection)
  const setSelection = useCallback(
    (paths: string[], anchor?: string | null, focused?: string | null) => {
      setSelectionRaw(paths, anchor, focused, tabId)
    },
    [setSelectionRaw, tabId]
  )
  const selectionAnchor = useAppStore((s) =>
    s.activeTabId === tabId ? s.selectionAnchor : null
  )
  // focusedPath / selected are read per-cell (FileItemHighlight) and via getState in handlers
  // so a 25k folder does not re-render every visible thumb on each click.
  const fileListScrollRequest = useAppStore((s) => s.fileListScrollRequest)
  const clearFileListScrollRequest = useAppStore((s) => s.clearFileListScrollRequest)
  const openEntry = useAppStore((s) => s.openEntry)
  const startRename = useAppStore((s) => s.startRename)
  const renamingPath = useAppStore((s) => s.renamingPath)
  const renameSource = useAppStore((s) => s.renameSource)
  const submitRename = useAppStore((s) => s.submitRename)
  const cancelRename = useAppStore((s) => s.cancelRename)
  const clipboard = useAppStore((s) => s.clipboard)
  const dragPaths = useAppStore((s) => s.dragPaths)
  const setDragPaths = useAppStore((s) => s.setDragPaths)
  const dropHighlightPath = useAppStore((s) => s.dropHighlightPath)
  const setDropHighlight = useAppStore((s) => s.setDropHighlight)
  const performTransfer = useAppStore((s) => s.performTransfer)
  const openContextMenu = useAppStore((s) => s.openContextMenu)
  const setSortRaw = useAppStore((s) => s.setSort)
  const setSort = useCallback(
    (sort: Parameters<typeof setSortRaw>[0]) => setSortRaw(sort, tabId),
    [setSortRaw, tabId]
  )
  const setScrollOffsetRaw = useAppStore((s) => s.setScrollOffset)
  const setScrollOffset = useCallback(
    (offset: number) => setScrollOffsetRaw(offset, tabId),
    [setScrollOffsetRaw, tabId]
  )
  const patchDetailsLayout = useAppStore((s) => s.patchDetailsLayout)
  const openDialog = useAppStore((s) => s.openDialog)
  const applySettingsPatch = useAppStore((s) => s.applySettingsPatch)
  const search = useAppStore((s) => s.tabs.find((t) => t.id === tabId)?.search ?? s.search)
  const recycleBin = useAppStore((s) => s.recycleBin)
  const restoreFromRecycleBinView = useAppStore((s) => s.restoreFromRecycleBinView)
  const focusPane = useAppStore((s) => s.focusPane)
  const setTreeFocusPath = useAppStore((s) => s.setTreeFocusPath)
  const paneTabIds = useAppStore((s) => s.paneTabIds)
  const viewLayout = useAppStore((s) => s.viewLayout)
  /** This pane’s tab owns its search — stays visible while you work in another pane (drag). */
  const searchMode = Boolean(search.active)
  const platform = useAppStore((s) => s.platform)
  const recycleMode = recycleBin.active && isFocusedSurface
  const overlayMode = searchMode || recycleMode
  const folderViews = useAppStore((s) => s.settings.folderViews)
  const columnMetaBump = useAppStore((s) => s.columnMetaBump)
  const bumpColumnMeta = useAppStore((s) => s.bumpColumnMeta)
  const mediaLibrary = useAppStore((s) => s.mediaLibrary)
  const userMetadataSession = useAppStore((s) => s.userMetadataSession)
  const mergeUserMetadataSessionValues = useAppStore((s) => s.mergeUserMetadataSessionValues)
  const clearUserMetadataSessionPath = useAppStore((s) => s.clearUserMetadataSessionPath)
  const notify = useAppStore((s) => s.notify)
  const hideNameExtensions = settings.hideNameExtensions
  const labelFor = (entry: DirEntry): string => {
    if (entry.ext.toLowerCase() === 'mfevirtual' || entry.name.toLowerCase().endsWith('.mfevirtual')) {
      return displayFileName(entry.name, hideNameExtensions)
    }
    return entry.kind === 'dir' ? entry.name : displayFileName(entry.name, hideNameExtensions)
  }

  const showEpisodeIconLabels = settings.mediaMetadata.showEpisodeIconLabels !== false
  const gridNameFor = (
    entry: DirEntry
  ): { code: string | null; title: string | null; fallback: string } => {
    const flags = mediaLibrary.items[entry.path.toLowerCase()]
    const fallback =
      entry.ext.toLowerCase() === 'mfevirtual' || entry.name.toLowerCase().endsWith('.mfevirtual')
        ? displayFileName(entry.name, hideNameExtensions)
        : entry.kind === 'dir'
          ? entry.name
          : displayFileName(entry.name, hideNameExtensions)
    if (!showEpisodeIconLabels) return { code: null, title: null, fallback }
    return {
      code: episodeIconLabel(flags),
      title: episodeIconTitle(flags),
      fallback
    }
  }

  const scrollRef = useRef<HTMLDivElement>(null)
  /** Scroll node in state so TanStack rebinds after the callback ref attaches. */
  const [scrollEl, setScrollElState] = useState<HTMLDivElement | null>(null)
  const ensurePaneFocus = useCallback((): void => {
    const idx = paneTabIds.indexOf(tabId)
    if (idx >= 0) focusPane(idx)
    // Leave tree keyboard focus so Ctrl+C/X/Delete operate on the file-list selection.
    // Skip the write when already clear — every click used to churn the whole store.
    if (useAppStore.getState().treeFocusPath != null) setTreeFocusPath(null)
    const el = scrollEl ?? scrollRef.current
    el?.focus({ preventScroll: true })
  }, [paneTabIds, tabId, focusPane, setTreeFocusPath, scrollEl])
  /** True after the user (or a follow-selection scroll) moved the list — skip Back-style restore. */
  const userScrolledRef = useRef(false)
  const detailsHeaderRef = useRef<HTMLDivElement>(null)
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  const typeaheadRef = useRef<{ buffer: string; timer: number }>({ buffer: '', timer: 0 })
  const [width, setWidth] = useState(800)
  const [scrollBoxH, setScrollBoxH] = useState(0)
  // Whole-view outline is for multi-pane drop targeting only (single-pane: noise).
  const cwdDropPath = useMemo(() => {
    if (!listing.path) return ''
    if (listing.virtualFolder) {
      return virtualFolderOpenCwdPath(listing.path, listing.virtualFolder.groupId)
    }
    return listing.path
  }, [listing.path, listing.virtualFolder])
  const bgDropActive = !!(
    viewLayout > 1 &&
    dropHighlightPath &&
    cwdDropPath &&
    samePath(dropHighlightPath, cwdDropPath)
  )
  const [marquee, setMarquee] = useState<{ l: number; t: number; w: number; h: number } | null>(
    null
  )
  const suppressClickRef = useRef(false)
  /** Paths with a content thumb (image / video strip / folder cover) — hide names in no-filename view. */
  const contentThumbPaths = useRef(new Map<string, boolean>())
  const contentThumbRaf = useRef(0)
  const [, setContentThumbTick] = useState(0)
  const noteContentThumb = useCallback((filePath: string, has: boolean) => {
    const k = filePath.toLowerCase()
    if (contentThumbPaths.current.get(k) === has) return
    // Default is icon-only — don't re-render the whole grid for the initial false.
    if (!has && !contentThumbPaths.current.has(k)) {
      contentThumbPaths.current.set(k, false)
      return
    }
    contentThumbPaths.current.set(k, has)
    if (contentThumbRaf.current) return
    contentThumbRaf.current = requestAnimationFrame(() => {
      contentThumbRaf.current = 0
      setContentThumbTick((n) => n + 1)
    })
  }, [])
  useEffect(() => {
    return () => {
      if (contentThumbRaf.current) cancelAnimationFrame(contentThumbRaf.current)
    }
  }, [])

  // details-view column customization
  const [liveWidths, setLiveWidths] = useState<Record<string, number> | null>(null)
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number } | null>(null)
  const [recycleSort, setRecycleSort] = useState<{
    key: 'name' | RecycleDetailsColId
    dir: 'asc' | 'desc'
  }>({ key: 'dateDeleted', dir: 'desc' })
  const [recycleColWidths, setRecycleColWidths] = useState<Record<string, number>>({})
  const [colDrag, setColDrag] = useState<DetailsColumnId | null>(null)
  const [colDrop, setColDrop] = useState<DetailsColumnId | 'end' | null>(null)
  const [metaByPath, setMetaByPath] = useState<Record<string, EntryColumnValues>>({})

  const folderPath = tab?.path ?? ''
  const owningView = useMemo(
    () => (tab ? resolveFolderViewForTab(tab, folderViews) : null),
    [tab, folderViews]
  )
  const detailsColumnsBase = owningView?.detailsColumns ?? settings.detailsColumns
  const umSettings = useMemo(
    () => settings.userMetadata ?? { enabled: false, sets: [], bindings: [] },
    [settings.userMetadata]
  )
  const cwdMetadataSet = useMemo(() => {
    if (!userMetadataEnabled || !folderPath) return null
    return resolveMetadataSet(folderPath, umSettings)
  }, [userMetadataEnabled, folderPath, umSettings])
  const userMetaFields = useMemo(
    () => cwdMetadataSet?.fields ?? [],
    [cwdMetadataSet]
  )
  const userMetaFieldsCatalog = useMemo(
    () => allUserMetadataFields(umSettings),
    [umSettings]
  )
  const iconBadgeField = useMemo(
    () => userMetaFields.find((f) => f.showOnIcon === true) ?? null,
    [userMetaFields]
  )
  const umFacets = useMemo(() => {
    if (
      userMetadataSession.folderPath &&
      folderPath &&
      samePath(userMetadataSession.folderPath, folderPath)
    ) {
      return userMetadataSession.facets
    }
    return {}
  }, [userMetadataSession.folderPath, userMetadataSession.facets, folderPath])
  const umFacetsActive = userMetadataEnabled && userMetadataFacetsActive(umFacets)
  const umValuesByPath = useMemo(() => {
    if (
      userMetadataSession.folderPath &&
      folderPath &&
      samePath(userMetadataSession.folderPath, folderPath)
    ) {
      return userMetadataSession.valuesByPath
    }
    return {}
  }, [userMetadataSession.folderPath, userMetadataSession.valuesByPath, folderPath])
  /** Column picker Media Metadata section: library folder or recognized subfolder. */
  const showMediaMetadataColumns =
    mediaMetadataEnabled &&
    Boolean(folderPath) &&
    Boolean(mediaLibrary.folderPath) &&
    samePath(folderPath, mediaLibrary.folderPath)
  const adsFieldCatalog = settings.adsFieldColumns
  /** Session-only width for the search Folder column (never written to settings). */
  const [searchFolderWidth, setSearchFolderWidth] = useState(
    columnMeta('folder').defaultWidth
  )
  /**
   * Folder column is search-only. Strip any legacy persisted `folder` entry from
   * normal browsing; inject Folder only while search is active.
   */
  const showFolderStatistics = settings.showFolderStatistics !== false
  const gitEnabled = settings.git?.enabled === true
  const gitShowOverlays = gitEnabled && settings.git.showOverlays
  const gitShowFolderIndicators = settings.git?.showFolderIndicators !== false
  const gitShowIgnored = settings.git?.showIgnored === true
  const gitShowStatusColumn = gitEnabled && settings.git.showStatusColumn
  const projectedVirtualFolders = useAppStore((s) => s.projectedVirtualFolders)
  const projectionEnabled =
    platform === 'win32' && settings.virtualFolderOsProjectionEnabled === true
  const refreshProjectedVirtualFolders = useAppStore((s) => s.refreshProjectedVirtualFolders)

  useEffect(() => {
    if (!projectionEnabled) return
    void refreshProjectedVirtualFolders()
    const id = window.setInterval(() => void refreshProjectedVirtualFolders(), 30_000)
    return () => window.clearInterval(id)
  }, [projectionEnabled, refreshProjectedVirtualFolders])

  const isProjectedVf = useCallback(
    (entryPath: string): boolean =>
      projectionEnabled && pathKey(entryPath) in projectedVirtualFolders,
    [projectionEnabled, projectedVirtualFolders]
  )

  const projectedMountPath = useCallback(
    (entryPath: string): string | null =>
      projectionEnabled ? (projectedVirtualFolders[pathKey(entryPath)] ?? null) : null,
    [projectionEnabled, projectedVirtualFolders]
  )

  const projectionBadge = useCallback(
    (entry: DirEntry): JSX.Element | null => {
      const isVf =
        entry.ext.toLowerCase() === 'mfevirtual' ||
        entry.name.toLowerCase().endsWith('.mfevirtual')
      if (!isVf || !isProjectedVf(entry.path)) return null
      const mount = projectedMountPath(entry.path)
      return (
        <span
          className="vf-projected-badge"
          title={mount ? `Projected to Windows (${mount})` : 'Projected to Windows'}
          aria-hidden
        >
          P
        </span>
      )
    },
    [isProjectedVf, projectedMountPath]
  )

  const userMetaIconBadge = useCallback(
    (entry: DirEntry): JSX.Element | null => {
      if (!iconBadgeField) return null
      const raw = umValuesByPath[entry.path]?.[iconBadgeField.id]
      if (iconBadgeField.type === 'boolean') {
        if (typeof raw !== 'boolean') return null
        const label = formatBooleanFieldValue(iconBadgeField, raw)
        return (
          <span className="user-meta-icon-badge" title={`${iconBadgeField.name}: ${label}`}>
            {label.slice(0, 3)}
          </span>
        )
      }
      if (iconBadgeField.type === 'choice' && typeof raw === 'string') {
        const opt = optionById(iconBadgeField, raw)
        if (!opt) return null
        return (
          <span className="user-meta-icon-badge" title={`${iconBadgeField.name}: ${opt.label}`}>
            {(opt.label || opt.key).slice(0, 3)}
          </span>
        )
      }
      if (iconBadgeField.type === 'iconTags' && Array.isArray(raw)) {
        const first = raw.find((id): id is string => typeof id === 'string')
        if (!first) return null
        const opt = optionById(iconBadgeField, first)
        if (!opt) return null
        const pack = normalizeIconPack(opt.lucidePack)
        const name = opt.lucideName?.trim() || DEFAULT_ICON_TAG_NAME
        const color = iconTagOptionColor(opt)
        return (
          <span
            className="user-meta-icon-badge is-glyph"
            title={`${iconBadgeField.name}: ${opt.label}`}
          >
            {packIconElement(pack, name, { size: 10, color, strokeWidth: 2 })}
          </span>
        )
      }
      return null
    },
    [iconBadgeField, umValuesByPath]
  )

  const gitByRoot = useAppStore((s) => s.gitByRoot)
  const virtualFolderMode = Boolean(listing.virtualFolder)
  const detailsColumns = useMemo(() => {
    const setFieldIds = new Set(cwdMetadataSet?.fields.map((f) => f.id) ?? [])
    const base = detailsColumnsBase.filter((c) => {
      if (c.id === 'folder') return false
      if (!showFolderStatistics && isFolderStatsColumnId(c.id)) return false
      if (c.id === 'gitStatus' && !gitShowStatusColumn) return false
      const metaFid = parseMetaColumnFieldId(c.id)
      if (metaFid && !setFieldIds.has(metaFid)) return false
      return true
    })
    const have = new Set(base.map((c) => c.id))
    const autoMeta =
      cwdMetadataSet && !searchMode
        ? cwdMetadataSet.fields
            .filter((f) => f.showAsColumn)
            .map((f) => {
              const id = metaColumnId(f.id) as DetailsColumnId
              return {
                id,
                width: columnMeta(id, adsFieldCatalog, userMetaFieldsCatalog).defaultWidth
              }
            })
            .filter((c) => !have.has(c.id))
        : []
    const withMeta = [...base, ...autoMeta]
    if (searchMode) return [{ id: 'folder' as const, width: searchFolderWidth }, ...withMeta]
    if (virtualFolderMode) return [{ id: 'folder' as const, width: 280 }, ...withMeta]
    return withMeta
  }, [
    searchMode,
    virtualFolderMode,
    detailsColumnsBase,
    searchFolderWidth,
    showFolderStatistics,
    gitShowStatusColumn,
    cwdMetadataSet,
    adsFieldCatalog,
    userMetaFieldsCatalog
  ])

  const gitLookupForEntry = useCallback(
    (entryPath: string): GitPathLookup | null => {
      if (!gitEnabled) return null
      return lookupGitForPath(gitByRoot, entryPath)
    },
    [gitEnabled, gitByRoot]
  )

  const gitBadge = useCallback(
    (entry: DirEntry): JSX.Element | null => {
      if (!gitShowOverlays) return null
      const lookup = gitLookupForEntry(entry.path)
      const overlay = entryGitOverlay(lookup, {
        isDir: entry.kind === 'dir',
        showOverlays: true,
        showFolderIndicators: gitShowFolderIndicators,
        showIgnored: gitShowIgnored
      })
      if (!overlay) return null
      return (
        <span
          className={`git-status-badge ${overlay.className}`}
          title={overlay.label}
          aria-hidden
        >
          {overlay.letter}
        </span>
      )
    },
    [gitShowOverlays, gitLookupForEntry, gitShowFolderIndicators, gitShowIgnored]
  )

  const gitAriaSuffix = useCallback(
    (entry: DirEntry): string => {
      if (!gitShowOverlays) return ''
      const lookup = gitLookupForEntry(entry.path)
      const overlay = entryGitOverlay(lookup, {
        isDir: entry.kind === 'dir',
        showOverlays: true,
        showFolderIndicators: gitShowFolderIndicators,
        showIgnored: gitShowIgnored
      })
      return overlay ? `, ${overlay.label}` : ''
    },
    [gitShowOverlays, gitLookupForEntry, gitShowFolderIndicators, gitShowIgnored]
  )

  const gitStatusCellText = useCallback(
    (entry: DirEntry): string => {
      if (!gitShowStatusColumn) return ''
      const lookup = gitLookupForEntry(entry.path)
      if (!lookup?.pathRow) return ''
      const label = gitStatusLabel(lookup.pathRow)
      return label === 'Clean' ? '' : label
    },
    [gitShowStatusColumn, gitLookupForEntry]
  )
  const detailsNameWidth = owningView?.detailsNameWidth ?? settings.detailsNameWidth
  const effectiveSort = useMemo(
    () => owningView?.sort ?? tab?.sort ?? { key: 'name' as const, dir: 'asc' as const },
    [owningView, tab?.sort]
  )
  // Search uses the same view as the folder (D29). Details still adds the Folder column.
  const viewMode = owningView?.viewMode ?? tab?.viewMode ?? 'largeIcons'
  const noFilenameView = viewMode === 'extraLargeIconsNoName'

  useEffect(() => {
    contentThumbPaths.current.clear()
    setContentThumbTick((n) => n + 1)
    const ta = typeaheadRef.current
    window.clearTimeout(ta.timer)
    ta.buffer = ''
  }, [folderPath, searchMode, search.results, recycleMode, recycleBin.items])

  const nameColWidth = liveWidths?.['name'] ?? detailsNameWidth
  const colWidth = (id: DetailsColumnId): number =>
    liveWidths?.[id] ??
    detailsColumns.find((c) => c.id === id)?.width ??
    columnMeta(id).defaultWidth

  const startColResize = useCallback(
    (e: React.PointerEvent, id: 'name' | DetailsColumnId): void => {
      e.preventDefault()
      e.stopPropagation()
      const startX = e.clientX
      const s = useAppStore.getState()
      const owning = s.owningFolderView()
      const cols = owning?.detailsColumns ?? s.settings.detailsColumns
      const nameW = owning?.detailsNameWidth ?? s.settings.detailsNameWidth
      const startW =
        id === 'name'
          ? nameW
          : id === 'folder'
            ? searchFolderWidth
            : (cols.find((c) => c.id === id)?.width ?? columnMeta(id).defaultWidth)
      const min = id === 'name' ? 120 : 50
      let w = startW
      const onMove = (ev: PointerEvent): void => {
        w = Math.max(min, Math.min(1200, Math.round(startW + ev.clientX - startX)))
        setLiveWidths({ [id]: w })
      }
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        setLiveWidths(null)
        if (id === 'name') void patchDetailsLayout({ detailsNameWidth: w })
        else if (id === 'folder') setSearchFolderWidth(w)
        else {
          const next = cols
            .filter((c) => c.id !== 'folder')
            .map((c) => (c.id === id ? { ...c, width: w } : c))
          if (!cols.some((c) => c.id === id)) {
            next.push({ id, width: w })
          }
          void patchDetailsLayout({ detailsColumns: next })
        }
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [patchDetailsLayout, searchFolderWidth]
  )

  const moveColumn = useCallback(
    (dragId: DetailsColumnId, target: DetailsColumnId | 'end'): void => {
      // Search Folder column stays pinned first — not part of saved layout.
      if (dragId === 'folder' || target === 'folder') return
      const s = useAppStore.getState()
      const owning = s.owningFolderView()
      const cur = (owning?.detailsColumns ?? s.settings.detailsColumns).filter(
        (c) => c.id !== 'folder'
      )
      const dragged = cur.find((c) => c.id === dragId)
      if (!dragged) return
      const without = cur.filter((c) => c.id !== dragId)
      const idx = target === 'end' ? -1 : without.findIndex((c) => c.id === target)
      const next =
        idx < 0 ? [...without, dragged] : [...without.slice(0, idx), dragged, ...without.slice(idx)]
      void patchDetailsLayout({ detailsColumns: next })
    },
    [patchDetailsLayout]
  )

  const toggleColumn = useCallback(
    (id: DetailsColumnId): void => {
      if (id === 'folder') return
      const s = useAppStore.getState()
      const owning = s.owningFolderView()
      const cur = (owning?.detailsColumns ?? s.settings.detailsColumns).filter(
        (c) => c.id !== 'folder'
      )
      const enabling = !cur.some((c) => c.id === id)
      const next = enabling
        ? [...cur, { id, width: columnMeta(id).defaultWidth }]
        : cur.filter((c) => c.id !== id)
      if (!enabling && isAdsFieldColumnId(id)) {
        const name = parseAdsFieldColumnName(id)
        if (name) {
          const key = name.toLowerCase()
          const adsFieldColumns = s.settings.adsFieldColumns.filter(
            (c) => c.stream.toLowerCase() !== key
          )
          if (adsFieldColumns.length !== s.settings.adsFieldColumns.length) {
            void applySettingsPatch({ adsFieldColumns })
          }
        }
      }
      void patchDetailsLayout({ detailsColumns: next })
    },
    [applySettingsPatch, patchDetailsLayout]
  )

  const clearAdsFieldColumns = useCallback((): void => {
    const s = useAppStore.getState()
    void applySettingsPatch({
      adsFieldColumns: [],
      detailsColumns: s.settings.detailsColumns.filter((c) => !isAdsFieldColumnId(c.id)),
      folderViews: s.settings.folderViews.map((v) => ({
        ...v,
        detailsColumns: v.detailsColumns.filter((c) => !isAdsFieldColumnId(c.id))
      }))
    })
    setHeaderMenu(null)
  }, [applySettingsPatch])

  const [listingAdsNames, setListingAdsNames] = useState<string[]>([])
  const [listingAdsLoading, setListingAdsLoading] = useState(false)

  useEffect(() => {
    if (!headerMenu) return
    const paths = listing.entries.map((e) => e.path).slice(0, ADS_LIST_NAMES_MANY_MAX_PATHS)
    let cancelled = false
    setListingAdsLoading(true)
    void (async () => {
      if (paths.length === 0) {
        if (!cancelled) {
          setListingAdsNames([])
          setListingAdsLoading(false)
        }
        return
      }
      try {
        const res = await api.ads.listNamesMany({ paths })
        if (cancelled) return
        setListingAdsNames(res.ok ? res.value.names : [])
      } catch {
        if (!cancelled) setListingAdsNames([])
      } finally {
        if (!cancelled) setListingAdsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [headerMenu, listing.entries])

  const streamValueMenuNames = useMemo(
    () =>
      streamValueMenuCandidateNames(
        listingAdsNames,
        adsFieldNamesFromColumnIds(detailsColumns.map((c) => c.id))
      ),
    [listingAdsNames, detailsColumns]
  )

  useEffect(() => {
    if (!headerMenu) return
    const close = (): void => setHeaderMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [headerMenu])

  // Callback ref: the scroll element is not rendered on every code path (empty
  // tab / error states), so a mount-only effect can miss it entirely and leave
  // `width` stuck at its initial value. Attaching here observes whichever
  // element is actually mounted. Transient 0 widths (detach/hide) are ignored.
  const setScrollEl = useCallback((el: HTMLDivElement | null): void => {
    scrollRef.current = el
    setScrollElState(el)
    resizeObserverRef.current?.disconnect()
    resizeObserverRef.current = null
    if (!el) return
    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
      if (el.clientHeight > 0) setScrollBoxH(el.clientHeight)
    })
    ro.observe(el)
    if (el.clientWidth > 0) setWidth(el.clientWidth)
    if (el.clientHeight > 0) setScrollBoxH(el.clientHeight)
    resizeObserverRef.current = ro
  }, [])

  const viewFilterOn = settings.viewFilterEnabled
  const viewPatterns = settings.viewFilterPatterns
  const isExcluded = useMemo(
    () => (e: { path: string; isHidden: boolean }) =>
      isExcludedByViewFilter(e, viewPatterns, viewFilterOn),
    [viewFilterOn, viewPatterns]
  )
  const fileMetaColumns = useMemo(
    () =>
      filterFileMetaFetchColumns(
        detailsColumns.map((c) => c.id),
        { showFolderStatistics }
      ),
    [detailsColumns, showFolderStatistics]
  )
  const dirMetaColumns = useMemo(
    () =>
      filterDirectoryMetaFetchColumns(
        detailsColumns.map((c) => c.id),
        { showFolderStatistics }
      ),
    [detailsColumns, showFolderStatistics]
  )
  const metaFetchColumns = useMemo(
    () => [...new Set([...fileMetaColumns, ...dirMetaColumns])],
    [fileMetaColumns, dirMetaColumns]
  )
  const requestedMetaRef = useRef(new Map<string, string>())
  const entryMetaStamp = (e: { mtimeMs: number; size: number }): string =>
    `${e.mtimeMs}:${e.size}`

  const recycleByPath = useMemo(() => {
    const m = new Map<string, RecycleBinItem>()
    for (const it of recycleBin.items) {
      const k = it.recyclePath.replace(/[/\\]+$/g, '').toLowerCase()
      if (k) m.set(k, it)
    }
    return m
  }, [recycleBin.items])

  const recycleColWidth = (id: RecycleDetailsColId): number =>
    recycleColWidths[id] ?? RECYCLE_DETAILS_COLS.find((c) => c.id === id)!.width
  const detailsTableWidth =
    viewMode === 'details'
      ? detailsTableMinWidth(
          nameColWidth,
          recycleMode
            ? RECYCLE_DETAILS_COLS.map((c) => recycleColWidth(c.id))
            : detailsColumns.map((c) => colWidth(c.id))
        )
      : 0

  const startRecycleColResize = useCallback(
    (e: React.PointerEvent, id: 'name' | RecycleDetailsColId): void => {
      e.preventDefault()
      e.stopPropagation()
      const startX = e.clientX
      const startW =
        id === 'name'
          ? nameColWidth
          : (recycleColWidths[id] ??
            RECYCLE_DETAILS_COLS.find((c) => c.id === id)!.width)
      const onMove = (ev: PointerEvent): void => {
        const w = Math.max(60, startW + (ev.clientX - startX))
        if (id === 'name') {
          setLiveWidths((prev) => ({ ...(prev ?? {}), name: w }))
        } else {
          setRecycleColWidths((prev) => ({ ...prev, [id]: w }))
        }
      }
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [nameColWidth, recycleColWidths]
  )

  const sourceEntries = useMemo(() => {
    if (recycleMode) {
      if (recycleBin.loading) return []
      return recycleBinItemsToEntries(recycleBin.items)
    }
    if (!searchMode) return listing.entries
    return searchResultsToEntries(search.results)
  }, [
    recycleMode,
    recycleBin.loading,
    recycleBin.items,
    searchMode,
    search.results,
    listing.entries
  ])

  useEffect(() => {
    setMetaByPath({})
    requestedMetaRef.current.clear()
  }, [folderPath, searchMode, recycleMode, metaFetchColumns])

  const metaForSort =
    !recycleMode &&
    (!SYNC_SORT_KEYS.has(effectiveSort.key) ||
      (showFolderStatistics && effectiveSort.key === 'size'))
      ? metaByPath
      : EMPTY_META_BY_PATH
  const entries = useMemo(() => {
    // Avoid copying 20k entries when the filter cannot hide anything.
    // Recycle Bin always shows the full bin (paths live under $Recycle.Bin —
    // a view-filter pattern for that name would empty the list).
    // Search: Show hidden ON → every hit (like Recycle Bin). OFF → view filter if eye is on.
    let filtered = sourceEntries
    if (searchMode && !recycleMode) {
      if (!settings.searchShowHidden && viewFilterOn) {
        filtered = filtered.filter((e) => !isExcluded(e))
      }
    } else if (viewFilterOn && !recycleMode) {
      filtered = filtered.filter((e) => !isExcluded(e))
    }
    const applyMedia =
      !recycleMode &&
      !searchMode &&
      mediaLibrary.isContainer &&
      folderPath &&
      samePath(folderPath, mediaLibrary.folderPath)
    if (applyMedia) {
      filtered = filtered.filter((e) => !isExcludedByMediaLibrary(e.path, mediaLibrary))
    }
    if (umFacetsActive && !recycleMode && !searchMode) {
      filtered = filtered.filter(
        (e) =>
          !isExcludedByUserMetadataFacets(umValuesByPath[e.path], umFacets, userMetaFields)
      )
    }
    const nameSort = nameSortModeOf(settings.nameSortMode)
    const foldersFirst =
      recycleMode || searchMode
        ? settings.foldersFirst
          : listingFoldersFirst({
              foldersFirst: settings.foldersFirst,
              mediaEnabled: settings.mediaMetadata.enabled,
              mixFilesAndFolders: settings.mediaMetadata.mixFilesAndFolders === true,
              isContainer: mediaLibrary.isContainer,
              listingPath: folderPath,
              containerPath: mediaLibrary.folderPath,
              viewMode
            })
    if (recycleMode) {
      const dirMul = recycleSort.dir === 'asc' ? 1 : -1
      return [...filtered].sort((a, b) => {
        if (foldersFirst) {
          const ad = a.kind === 'dir' ? 0 : 1
          const bd = b.kind === 'dir' ? 0 : 1
          if (ad !== bd) return ad - bd
        }
        let cmp = 0
        if (recycleSort.key === 'name') {
          cmp = compareNames(a.name, b.name, nameSort)
        } else if (recycleSort.key === 'dateDeleted') {
          cmp = (a.mtimeMs || 0) - (b.mtimeMs || 0)
        } else if (recycleSort.key === 'size') {
          cmp = (a.size || 0) - (b.size || 0)
        } else if (recycleSort.key === 'type') {
          cmp = typeLabel(a.ext, a.kind === 'dir').localeCompare(
            typeLabel(b.ext, b.kind === 'dir'),
            undefined,
            { sensitivity: 'base' }
          )
        } else if (recycleSort.key === 'origin') {
          const ao = recycleByPath.get(a.path.toLowerCase())?.deletedFrom ?? ''
          const bo = recycleByPath.get(b.path.toLowerCase())?.deletedFrom ?? ''
          cmp = compareNames(ao, bo, nameSort)
        }
        if (cmp === 0) {
          cmp = compareNames(a.name, b.name, nameSort)
        }
        return cmp * dirMul
      })
    }
    const sort = effectiveSort
    // Size display for folders uses async TotalSize ADS, but DirEntry.size is always 0.
    // Re-sort here with meta bytes so asc/desc matches the Size column (not name order).
    if (sort.key === 'size' && showFolderStatistics) {
      const dirMul = sort.dir === 'asc' ? 1 : -1
      return [...filtered].sort((a, b) => {
        if (foldersFirst) {
          const ad = a.kind === 'dir' ? 0 : 1
          const bd = b.kind === 'dir' ? 0 : 1
          if (ad !== bd) return ad - bd
        }
        let cmp =
          entrySizeSortBytes(a, metaForSort[a.path]?.size) -
          entrySizeSortBytes(b, metaForSort[b.path]?.size)
        if (cmp === 0) {
          cmp = compareNames(a.name, b.name, nameSort)
        }
        return cmp * dirMul
      })
    }
    if (SYNC_SORT_KEYS.has(sort.key)) {
      // Thumbnail/icon: season → episode (show tiles). Name and Manual (real
      // folders) both use it. List/Details follow the active column. Virtual
      // Folder Manual stays document order.
      const episodeOrder =
        !recycleMode &&
        !searchMode &&
        settings.mediaMetadata.enabled &&
        isThumbnailViewMode(viewMode) &&
        (sort.key === 'name' || (sort.key === 'manual' && !listing.virtualFolder))
          ? buildEpisodeSortLookup(mediaLibrary.items, filtered)
          : undefined
      if (episodeOrder) {
        return sortEntries(filtered, sort, foldersFirst, { episodeOrder, nameSort })
      }
      // Normal folder browsing: store keeps listing sorted (loadListing / setSort).
      if (!searchMode) return filtered
      return sortEntries(filtered, sort, foldersFirst, { nameSort })
    }
    const colId = sort.key as DetailsColumnId
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      if (foldersFirst) {
        const ad = a.kind === 'dir' ? 0 : 1
        const bd = b.kind === 'dir' ? 0 : 1
        if (ad !== bd) return ad - bd
      }
      const av = detailCellValue(colId, a, metaForSort[a.path], showFolderStatistics)
      const bv = detailCellValue(colId, b, metaForSort[b.path], showFolderStatistics)
      let cmp = compareColumnValues(colId, av, bv, nameSort)
      if (cmp === 0) {
        cmp = compareNames(a.name, b.name, nameSort)
      }
      return cmp * dir
    })
  }, [
    sourceEntries,
    effectiveSort,
    settings.foldersFirst,
    settings.nameSortMode,
    settings.mediaMetadata.enabled,
    settings.mediaMetadata.mixFilesAndFolders,
    settings.searchShowHidden,
    viewMode,
    isExcluded,
    viewFilterOn,
    metaForSort,
    recycleMode,
    recycleSort,
    recycleByPath,
    searchMode,
    showFolderStatistics,
    mediaLibrary,
    listing.virtualFolder,
    folderPath,
    umFacetsActive,
    umFacets,
    umValuesByPath,
    userMetaFields
  ])
  const shouldShowLoadingOverlay =
    listing.loading && listing.loadingOverlay === true && entries.length > 0
  const [loadingSurfaceVisible, setLoadingSurfaceVisible] = useState(false)
  const [loadingSurfaceExiting, setLoadingSurfaceExiting] = useState(false)

  useEffect(() => {
    if (shouldShowLoadingOverlay) {
      setLoadingSurfaceVisible(true)
      setLoadingSurfaceExiting(false)
      return
    }
    if (!loadingSurfaceVisible) return
    setLoadingSurfaceExiting(true)
    const timer = setTimeout(() => {
      setLoadingSurfaceVisible(false)
      setLoadingSurfaceExiting(false)
    }, 120)
    return () => clearTimeout(timer)
  }, [shouldShowLoadingOverlay, loadingSurfaceVisible])

  // Selection highlight is per-cell (FileItemHighlight); handlers use getState().
  // O(1) path → index for keyboard / shift-range (never findIndex over 25k).
  const entryIndexByPath = useMemo(() => {
    const m = new Map<string, number>()
    for (let i = 0; i < entries.length; i++) {
      m.set(entries[i]!.path.toLowerCase(), i)
    }
    return m
  }, [entries])

  const indexOfPath = useCallback(
    (p: string): number => entryIndexByPath.get(p.toLowerCase()) ?? -1,
    [entryIndexByPath]
  )

  const cutSet = useMemo(
    () => new Set(clipboard?.mode === 'cut' ? clipboard.paths.map((p) => p.toLowerCase()) : []),
    [clipboard]
  )

  const isGrid = viewMode in GRID_SPECS
  const spec = isGrid ? GRID_SPECS[viewMode as GridMode] : null
  const columns = spec ? Math.max(1, Math.floor(width / spec.cellW)) : 1
  const rowCount = spec ? Math.ceil(entries.length / columns) : entries.length
  // Only list (not Details) recycle rows show a path under the name — need taller rows.
  // Details must stay at the normal 24px or columns look vertically misaligned.
  const rowHeight = spec
    ? spec.cellH
    : recycleMode && viewMode !== 'details'
      ? 40
      : 24

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollEl,
    estimateSize: () => rowHeight,
    // Rows above and below the viewport stay mounted so their thumbnails
    // prefetch and so a wheel tick does not rebuild the visible cells.
    overscan: 6
  })

  // TanStack Virtual caches row sizes and does not re-measure when
  // estimateSize changes (e.g. switching view modes / leaving Recycle Bin).
  useLayoutEffect(() => {
    virtualizer.measure()
  }, [rowHeight, columns, overlayMode, viewMode, virtualizer, rowCount, width, scrollBoxH, scrollEl])

  const ensureRowVisible = useCallback(
    (rowIdx: number, opts?: { programmatic?: boolean }): void => {
      const el = scrollRef.current
      if (!el) return
      // Programmatic scrolls (history Back focus, rename follow) must not mark
      // the user as having scrolled — that would skip later history restore.
      if (!opts?.programmatic) userScrolledRef.current = true
      const top = rowIdx * rowHeight
      const bottom = top + rowHeight
      const viewTop = el.scrollTop
      const viewBottom = viewTop + el.clientHeight
      if (top >= viewTop && bottom <= viewBottom) return
      const next = top < viewTop ? top : Math.max(0, bottom - el.clientHeight)
      el.scrollTop = next
      virtualizer.scrollToOffset(next)
      noteFileViewScroll(tabId, next)
      setScrollOffset(next)
    },
    [rowHeight, virtualizer, tabId, setScrollOffset]
  )

  // Only the virtual rows — never the whole listing (Size used to enqueue every file).
  // Prefer painted items; fall back / widen with scroll-box geometry when TanStack
  // has not measured yet (short lists) or lags one wheel tick behind.
  const virtualItems = virtualizer.getVirtualItems()
  const visibleSpan = visibleIndexRange({
    rangeStart: virtualItems[0]?.index ?? virtualizer.range?.startIndex,
    rangeEnd: virtualItems.length
      ? virtualItems[virtualItems.length - 1]!.index
      : virtualizer.range?.endIndex,
    rowCount,
    scrollTop: scrollEl?.scrollTop ?? 0,
    clientHeight: scrollBoxH || scrollEl?.clientHeight || 0,
    rowHeight,
    overscan: 5
  })
  const visibleRangeStart = visibleSpan?.start ?? 0
  const visibleRangeEnd = visibleSpan?.end ?? -1
  const visibleItemPaths = useMemo(() => {
    const out: string[] = []
    if (visibleRangeEnd < visibleRangeStart) return out
    for (let row = visibleRangeStart; row <= visibleRangeEnd; row++) {
      if (spec) {
        const start = row * columns
        for (let i = 0; i < columns; i++) {
          const e = entries[start + i]
          if (e) out.push(e.path)
        }
      } else {
        const e = entries[row]
        if (e) out.push(e.path)
      }
    }
    return out
  }, [visibleRangeStart, visibleRangeEnd, entries, spec, columns])
  const itemAdsByPath = useItemAdsOverlays(
    visibleItemPaths,
    platform === 'win32' && !recycleMode,
    folderPath
  )

  // Prefetch folder glyphs into the session Map before / while rows mount so tab
  // switches hit cache on first paint (names + icons together).
  useEffect(() => {
    const probe = entries.find((e) => e.kind === 'dir')?.path ?? folderPath
    if (probe) warmGenericFolderShellIcons(probe)
    const size = spec ? Math.min(spec.thumb, 48) : 16
    for (const e of entries) {
      if (e.kind === 'dir') warmShellIcon(e.path, size, true)
    }
  }, [entries, folderPath, spec])

  useEffect(() => {
    if (!columnMetaBump.path) return
    const target = columnMetaBump.path
    clearUserMetadataSessionPath(target)
    if (metaFetchColumns.length === 0) return
    if (samePath(target, folderPath)) {
      setMetaByPath({})
      requestedMetaRef.current.clear()
      return
    }
    setMetaByPath((prev) => {
      const next = { ...prev }
      for (const k of Object.keys(next)) {
        if (samePath(k, target)) delete next[k]
      }
      return next
    })
    for (const k of [...requestedMetaRef.current.keys()]) {
      if (samePath(k, target)) requestedMetaRef.current.delete(k)
    }
  }, [columnMetaBump.rev, columnMetaBump.path, folderPath, metaFetchColumns, clearUserMetadataSessionPath])

  // Runs after invalidate-on-bump so requestedMeta is cleared before we enqueue again.
  useEffect(() => {
    if (metaFetchColumns.length === 0 || visibleRangeEnd < visibleRangeStart) return
    const needed: string[] = []
    const stale: string[] = []
    const consider = (e: (typeof entries)[number] | undefined): void => {
      if (!e) return
      const want = e.kind === 'dir' ? dirMetaColumns.length > 0 : fileMetaColumns.length > 0
      if (!want) return
      const stamp = entryMetaStamp(e)
      const prev = requestedMetaRef.current.get(e.path)
      if (prev === stamp) return
      if (prev !== undefined) stale.push(e.path)
      requestedMetaRef.current.set(e.path, stamp)
      needed.push(e.path)
    }
    for (let row = visibleRangeStart; row <= visibleRangeEnd; row++) {
      if (spec) {
        const start = row * columns
        for (let i = 0; i < columns; i++) consider(entries[start + i])
      } else {
        consider(entries[row])
      }
    }
    if (stale.length > 0) {
      setMetaByPath((prev) => {
        let next: Record<string, EntryColumnValues> | null = null
        for (const p of stale) {
          if (prev[p] === undefined) continue
          if (!next) next = { ...prev }
          delete next[p]
        }
        return next ?? prev
      })
    }
    if (needed.length === 0) return
    void (async () => {
      const res = await api.meta.getMany({ paths: needed, columns: metaFetchColumns })
      if (!res.ok) {
        for (const p of needed) requestedMetaRef.current.delete(p)
        return
      }
      // Apply even if this effect was superseded. Clearing requested + dropping
      // the payload left newly visible rows blank until the next wheel tick.
      setMetaByPath((prev) => ({ ...prev, ...res.value.values }))
    })()
  }, [
    visibleRangeStart,
    visibleRangeEnd,
    entries,
    spec,
    columns,
    metaFetchColumns,
    fileMetaColumns,
    dirMetaColumns,
    scrollBoxH,
    rowCount,
    rowHeight,
    // After ADS/metadata saves, bump clears rows from metaByPath + requestedMeta —
    // must re-run so visible cells refill (mtime often unchanged on NTFS ADS).
    columnMetaBump.rev
  ])

  // Facet filter + icon badge: raw user-metadata values (session cache).
  useEffect(() => {
    if (recycleMode || searchMode || !userMetadataEnabled) return
    if (!umFacetsActive && !iconBadgeField) return
    const needAll = umFacetsActive
    const paths = needAll
      ? sourceEntries.map((e) => e.path)
      : visibleItemPaths
    if (paths.length === 0) return
    const missing = paths.filter((p) => umValuesByPath[p] === undefined)
    if (missing.length === 0) return
    let cancelled = false
    void (async () => {
      try {
        const chunk = 80
        const merged: Record<string, Record<string, unknown>> = {}
        for (let i = 0; i < missing.length; i += chunk) {
          const slice = missing.slice(i, i + chunk)
          const res = await call(api.userMetadata.getMany({ paths: slice }))
          if (cancelled) return
          for (const p of slice) {
            merged[p] = { ...(res[p]?.values ?? {}) }
          }
        }
        if (!cancelled && Object.keys(merged).length) mergeUserMetadataSessionValues(merged)
      } catch {
        /* soft */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    recycleMode,
    searchMode,
    userMetadataEnabled,
    umFacetsActive,
    iconBadgeField,
    sourceEntries,
    visibleItemPaths,
    umValuesByPath,
    mergeUserMetadataSessionValues,
    columnMetaBump.rev
  ])

  // Search / Recycle overlays must not rewrite the tab's folder scrollOffset.
  // Otherwise Close leaves you scrolled past the end of the real listing (gaps /
  // empty viewport) — especially after a long bin list on a NAS.
  const folderScrollRef = useRef(0)
  const wasOverlayRef = useRef(overlayMode)
  useLayoutEffect(() => {
    const el = scrollRef.current
    const was = wasOverlayRef.current
    wasOverlayRef.current = overlayMode
    if (!el) return
    if (overlayMode && !was) {
      folderScrollRef.current = el.scrollTop
      el.scrollTop = 0
      virtualizer.scrollToOffset(0)
      return
    }
    if (!overlayMode && was) {
      const y = folderScrollRef.current
      el.scrollTop = y
      virtualizer.measure()
      virtualizer.scrollToOffset(y)
    }
  }, [overlayMode, virtualizer])

  // Keep the item being renamed in view (F2, new folder/file, tree rename…).
  useLayoutEffect(() => {
    if (!renamingPath) return
    const idx = indexOfPath(renamingPath)
    if (idx < 0) return
    ensureRowVisible(spec ? Math.floor(idx / columns) : idx, { programmatic: true })
  }, [renamingPath, indexOfPath, spec, columns, ensureRowVisible])

  // Reveal / open-location / any finished rename: follow the item after it re-sorts.
  useLayoutEffect(() => {
    if (!fileListScrollRequest) return
    const idx = indexOfPath(fileListScrollRequest.path)
    if (idx < 0) return
    ensureRowVisible(spec ? Math.floor(idx / columns) : idx, { programmatic: true })
    clearFileListScrollRequest()
  }, [fileListScrollRequest, indexOfPath, spec, columns, ensureRowVisible, clearFileListScrollRequest])

  // Explorer-style keyboard navigation: arrows, Home/End, PageUp/Down (+ Shift range),
  // and letter typeahead (next name starting with typed prefix).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Only the focused pane handles window-level file-view keys.
      if (!isFocusedSurface) return
      const s = useAppStore.getState()
      if (
        s.dialog ||
        s.contextMenu ||
        s.imageViewer ||
        s.imageEditor ||
        s.renamingPath ||
        s.addressEditing
      ) {
        return
      }
      if (isEditingTarget(e.target)) return
      if (entries.length === 0) return
      // Don't steal keys while the folder tree / preview has focus.
      if (
        e.target instanceof Element &&
        e.target.closest('.tree, .pane-tree, .preview, .pane-preview')
      ) {
        return
      }

      const focusIdx = ((): number => {
        const st = useAppStore.getState()
        const focused =
          st.activeTabId === tabId
            ? st.focusedPath
            : (st.tabs.find((t) => t.id === tabId)?.selected.slice(-1)[0] ?? null)
        if (focused) {
          const i = indexOfPath(focused)
          if (i >= 0) return i
        }
        const sel = st.tabs.find((t) => t.id === tabId)?.selected ?? []
        for (let i = sel.length - 1; i >= 0; i--) {
          const idx = indexOfPath(sel[i]!)
          if (idx >= 0) return idx
        }
        return -1
      })()

      const selectAndScroll = (target: number): void => {
        const targetPath = entries[target]!.path
        setSelection([targetPath], targetPath, targetPath)
        const rowIdx = spec ? Math.floor(target / columns) : target
        ensureRowVisible(rowIdx)
      }

      // Typeahead: printable character → next item whose name starts with the buffer.
      if (
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        e.key.length === 1 &&
        e.key !== ' '
      ) {
        // Ignore non-printable / control characters (e.g. Escape is length > 1 anyway).
        if (e.key < ' ' || e.key === '\x7f') return
        e.preventDefault()
        const ta = typeaheadRef.current
        window.clearTimeout(ta.timer)
        const ch = e.key
        if (ta.buffer.length === 1 && ta.buffer.toLocaleLowerCase() === ch.toLocaleLowerCase()) {
          // Same letter again → cycle matches for that letter (Explorer-style).
        } else {
          ta.buffer += ch
        }
        ta.timer = window.setTimeout(() => {
          ta.buffer = ''
        }, TYPEAHEAD_MS)

        const found = findTypeaheadIndex(entries, ta.buffer, focusIdx)
        if (found >= 0) selectAndScroll(found)
        return
      }

      const key = e.key
      const navKeys = new Set([
        'Home',
        'End',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'PageUp',
        'PageDown'
      ])
      if (!navKeys.has(key)) return
      // Leave Alt+arrows to shell back/forward.
      if (e.altKey) return
      // List/details: horizontal arrows unused (reserved for future tree focus).
      if (!spec && (key === 'ArrowLeft' || key === 'ArrowRight')) return

      e.preventDefault()
      typeaheadRef.current.buffer = ''

      const pageRows = Math.max(
        1,
        Math.floor((scrollRef.current?.clientHeight ?? rowHeight * 10) / rowHeight) - 1
      )
      const last = entries.length - 1
      let target = focusIdx

      switch (key) {
        case 'Home':
          target = 0
          break
        case 'End':
          target = last
          break
        case 'ArrowUp':
          if (focusIdx < 0) target = 0
          else target = spec ? Math.max(0, focusIdx - columns) : Math.max(0, focusIdx - 1)
          break
        case 'ArrowDown':
          if (focusIdx < 0) target = 0
          else target = spec ? Math.min(last, focusIdx + columns) : Math.min(last, focusIdx + 1)
          break
        case 'ArrowLeft':
          target = focusIdx < 0 ? 0 : Math.max(0, focusIdx - 1)
          break
        case 'ArrowRight':
          target = focusIdx < 0 ? 0 : Math.min(last, focusIdx + 1)
          break
        case 'PageUp':
          if (focusIdx < 0) target = 0
          else
            target = spec
              ? Math.max(0, focusIdx - pageRows * columns)
              : Math.max(0, focusIdx - pageRows)
          break
        case 'PageDown':
          if (focusIdx < 0) target = 0
          else
            target = spec
              ? Math.min(last, focusIdx + pageRows * columns)
              : Math.min(last, focusIdx + pageRows)
          break
      }

      target = Math.max(0, Math.min(last, target))
      const targetPath = entries[target]!.path

      if (e.shiftKey) {
        const anchorPath = selectionAnchor ?? (focusIdx >= 0 ? entries[focusIdx]!.path : targetPath)
        const anchorIdx = indexOfPath(anchorPath)
        const a = anchorIdx >= 0 ? anchorIdx : target
        const [from, to] = a < target ? [a, target] : [target, a]
        setSelection(
          entries.slice(from, to + 1).map((en) => en.path),
          anchorPath,
          targetPath
        )
        const rowIdx = spec ? Math.floor(target / columns) : target
        ensureRowVisible(rowIdx)
      } else {
        selectAndScroll(target)
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    isFocusedSurface,
    entries,
    tabId,
    indexOfPath,
    selectionAnchor,
    setSelection,
    spec,
    columns,
    rowHeight,
    ensureRowVisible
  ])

  // Layout is deterministic, so marquee hits are pure math over all entries
  // (not just the virtualized ones). Rect is in content coordinates.
  const marqueeHitTest = (l: number, t: number, w: number, h: number): string[] => {
    const r = l + w
    const b = t + h
    const hits: string[] = []
    for (let i = 0; i < entries.length; i++) {
      let x: number, y: number, cw: number, ch: number
      if (spec) {
        x = (i % columns) * spec.cellW
        y = Math.floor(i / columns) * spec.cellH
        cw = spec.cellW - 8
        ch = spec.cellH - 8
      } else {
        x = 0
        y = i * rowHeight
        cw = width
        ch = rowHeight
      }
      if (l < x + cw && r > x && t < y + ch && b > y) hits.push(entries[i]!.path)
    }
    return hits
  }
  const marqueeHitTestRef = useRef(marqueeHitTest)
  useEffect(() => {
    marqueeHitTestRef.current = marqueeHitTest
  })

  const startMarquee = useCallback(
    (e: React.MouseEvent): void => {
      const el = scrollRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      // ignore presses on the scrollbars
      if (e.clientX - rect.left >= el.clientWidth || e.clientY - rect.top >= el.clientHeight)
        return
      e.preventDefault()

      const additive = e.ctrlKey || e.shiftKey
      const base = additive
        ? (useAppStore.getState().tabs.find((t) => t.id === useAppStore.getState().activeTabId)
            ?.selected ?? [])
        : []
      const baseSet = new Set(base.map((p) => p.toLowerCase()))

      const toContent = (cx: number, cy: number): { x: number; y: number } => {
        const r = el.getBoundingClientRect()
        return {
          x: Math.max(0, Math.min(cx - r.left + el.scrollLeft, el.scrollWidth)),
          y: Math.max(0, Math.min(cy - r.top + el.scrollTop, el.scrollHeight))
        }
      }
      const origin = toContent(e.clientX, e.clientY)
      let lastClient = { x: e.clientX, y: e.clientY }
      let active = false
      let raf = 0

      const apply = (): void => {
        const cur = toContent(lastClient.x, lastClient.y)
        const l = Math.min(origin.x, cur.x)
        const t = Math.min(origin.y, cur.y)
        const w = Math.abs(origin.x - cur.x)
        const h = Math.abs(origin.y - cur.y)
        setMarquee({ l, t, w, h })
        const hits = marqueeHitTestRef.current(l, t, w, h)
        const sel = additive ? [...base, ...hits.filter((p) => !baseSet.has(p.toLowerCase()))] : hits
        const focus = hits[hits.length - 1] ?? sel[sel.length - 1] ?? null
        const anchor = additive
          ? (useAppStore.getState().selectionAnchor ?? sel[0] ?? null)
          : (sel[0] ?? null)
        setSelection(sel, anchor, focus)
      }

      const onMove = (ev: MouseEvent): void => {
        lastClient = { x: ev.clientX, y: ev.clientY }
        if (!active) {
          if (Math.abs(ev.clientX - e.clientX) < 4 && Math.abs(ev.clientY - e.clientY) < 4) return
          active = true
        }
        apply()
      }
      // Auto-scroll while the pointer sits near/beyond the top or bottom edge.
      const tick = (): void => {
        if (active) {
          const r = el.getBoundingClientRect()
          let dy = 0
          if (lastClient.y < r.top + 24) dy = -Math.ceil((r.top + 24 - lastClient.y) / 4)
          else if (lastClient.y > r.bottom - 24) dy = Math.ceil((lastClient.y - (r.bottom - 24)) / 4)
          if (dy !== 0) {
            el.scrollTop += dy
            apply()
          }
        }
        raf = requestAnimationFrame(tick)
      }
      const onUp = (): void => {
        cancelAnimationFrame(raf)
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        setMarquee(null)
        // A plain background click (no drag) clears / keeps the base selection.
        if (!active) setSelection(base, null, null)
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
      raf = requestAnimationFrame(tick)
    },
    [setSelection]
  )

  // Restore history/tab scroll after the listing for this folder is on screen.
  // Re-apply until the user scrolls — a NAS re-list remounts virtual rows.
  const listingPath = listing.path
  const applyingRestoreRef = useRef(false)
  const restoreFolderRef = useRef(folderPath)
  if (restoreFolderRef.current !== folderPath) {
    restoreFolderRef.current = folderPath
    userScrolledRef.current = false
  }
  const tabScrollOffset = tab?.scrollOffset
  useLayoutEffect(() => {
    if (overlayMode || fileListScrollRequest) return
    if (tabScrollOffset == null || !folderPath) return
    if (userScrolledRef.current) return
    if (!samePath(listingPath, folderPath)) return
    // Wait for a real listing of this folder — provisional child rows under a
    // parent path (loading overlay) must not consume the history scroll offset.
    if (listing.loading) return
    const el = scrollRef.current
    if (!el) return
    applyingRestoreRef.current = true
    el.scrollTop = tabScrollOffset
    virtualizer.scrollToOffset(tabScrollOffset)
    requestAnimationFrame(() => {
      applyingRestoreRef.current = false
    })
  }, [
    folderPath,
    listingPath,
    listing.loading,
    entries.length,
    overlayMode,
    fileListScrollRequest,
    virtualizer,
    tabScrollOffset
  ])

  const pendingScrollRef = useRef(0)
  const scrollSaveTimerRef = useRef(0)
  const syncDetailsHeaderScroll = useCallback((): void => {
    const list = scrollRef.current
    const header = detailsHeaderRef.current
    if (!list || !header) return
    if (header.scrollLeft !== list.scrollLeft) header.scrollLeft = list.scrollLeft
  }, [])

  const onDetailsHeaderWheel = (e: WheelEvent<HTMLDivElement>): void => {
    const list = scrollRef.current
    if (!list) return
    if (e.deltaX) list.scrollLeft += e.deltaX
    if (e.shiftKey && e.deltaY) list.scrollLeft += e.deltaY
    else if (e.deltaY) list.scrollTop += e.deltaY
  }

  const onScroll = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    syncDetailsHeaderScroll()
    // Overlay scroll is ephemeral — never persist onto the tab folder position.
    if (overlayMode) return
    // Do not write scrollOffset into Zustand every frame — that re-renders the
    // whole explorer (tabs subscription) and feels like a 20k-file hitch.
    pendingScrollRef.current = el.scrollTop
    noteFileViewScroll(tabId, el.scrollTop)
    if (!applyingRestoreRef.current) userScrolledRef.current = true
    if (applyingRestoreRef.current) return
    if (scrollSaveTimerRef.current) return
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = 0
      setScrollOffset(pendingScrollRef.current)
    }, 150)
  }, [setScrollOffset, overlayMode, syncDetailsHeaderScroll, tabId])

  useEffect(() => {
    return () => {
      if (scrollSaveTimerRef.current) {
        window.clearTimeout(scrollSaveTimerRef.current)
        scrollSaveTimerRef.current = 0
        // Don't flush overlay scroll onto the tab.
        if (!wasOverlayRef.current) setScrollOffset(pendingScrollRef.current)
      }
    }
  }, [setScrollOffset])

  useLayoutEffect(() => {
    syncDetailsHeaderScroll()
  }, [detailsTableWidth, viewMode, syncDetailsHeaderScroll])

  /** Compute the selection that modifiers would produce (sync — needed before drag starts). */
  const selectionForModifiers = useCallback(
    (
      entry: DirEntry,
      mods: { ctrlKey: boolean; shiftKey: boolean }
    ): { paths: string[]; anchor: string; focused: string } => {
      const path = entry.path
      const current =
        useAppStore.getState().tabs.find((t) => t.id === tabId)?.selected ?? []
      if (mods.ctrlKey) {
        const has = current.some((p) => samePath(p, path))
        const paths = has ? current.filter((p) => !samePath(p, path)) : [...current, path]
        return { paths, anchor: path, focused: path }
      }
      const anchor =
        useAppStore.getState().activeTabId === tabId
          ? useAppStore.getState().selectionAnchor
          : null
      if (mods.shiftKey && anchor) {
        const anchorIdx = indexOfPath(anchor)
        const idx = indexOfPath(path)
        if (anchorIdx >= 0 && idx >= 0) {
          const [from, to] = anchorIdx < idx ? [anchorIdx, idx] : [idx, anchorIdx]
          return {
            paths: entries.slice(from, to + 1).map((en) => en.path),
            anchor,
            focused: path
          }
        }
      }
      return { paths: [path], anchor: path, focused: path }
    },
    [tabId, indexOfPath, entries]
  )

  const selectWithModifiers = useCallback(
    (entry: DirEntry, e: React.MouseEvent): void => {
      const next = selectionForModifiers(entry, e)
      setSelection(next.paths, next.anchor, next.focused)
    },
    [selectionForModifiers, setSelection]
  )

  /** Checkbox click = Ctrl-toggle (additive select / deselect). */
  const toggleItemCheckbox = useCallback(
    (entry: DirEntry): void => {
      const next = selectionForModifiers(entry, { ctrlKey: true, shiftKey: false })
      setSelection(next.paths, next.anchor, next.focused)
    },
    [selectionForModifiers, setSelection]
  )

  const itemCheckboxes = settings.itemCheckboxes

  const itemCheck = (entry: DirEntry, isSel: boolean): JSX.Element | null => {
    if (!itemCheckboxes) return null
    return (
      <input
        type="checkbox"
        className="item-check"
        checked={isSel}
        tabIndex={-1}
        aria-label={isSel ? `Deselect ${entry.name}` : `Select ${entry.name}`}
        onPointerDown={(e) => {
          // Toggle on press (not click): preventDefault on pointerdown would suppress
          // the click event and force a second press to tick the box.
          if (e.button !== 0) return
          e.stopPropagation()
          e.preventDefault()
          toggleItemCheckbox(entry)
          suppressClickRef.current = true
        }}
        onMouseDown={(e) => {
          e.stopPropagation()
          e.preventDefault()
        }}
        onClick={(e) => {
          e.stopPropagation()
          e.preventDefault()
        }}
        onChange={() => {
          /* selection is the source of truth; toggled in pointerdown */
        }}
      />
    )
  }

  const highlightDropDest = useCallback(
    (dest: string | null): void => {
      setDropHighlight(dest)
    },
    [setDropHighlight]
  )

  const clearDragVisuals = useCallback((): void => {
    setDragPaths([])
    setDropHighlight(null)
  }, [setDragPaths, setDropHighlight])

  const onItemPointerDown = useCallback(
    (entry: DirEntry, e: React.PointerEvent): void => {
      if (e.button !== 0 && e.button !== 2) return
      // Checkbox owns its own toggle — don't treat as a row select/drag start.
      if ((e.target as HTMLElement | null)?.closest?.('.item-check')) return
      if (renameSource === 'files' && renamingPath !== null && samePath(renamingPath, entry.path)) {
        return
      }

      ensurePaneFocus()

      const selNow =
        useAppStore.getState().tabs.find((t) => t.id === tabId)?.selected ?? []
      const alreadySelected = selNow.some((p) => samePath(p, entry.path))

      // Recycle Bin: selection only (no left/right file-drag from bin rows).
      if (recycleMode) {
        if (e.button === 2) {
          if (!alreadySelected) setSelection([entry.path], entry.path, entry.path)
          return
        }
        if (!e.ctrlKey && !e.shiftKey && alreadySelected) {
          suppressClickRef.current = false
          return
        }
        const next = selectionForModifiers(entry, e)
        setSelection(next.paths, next.anchor, next.focused)
        suppressClickRef.current = true
        return
      }

      if (e.button === 2) {
        e.preventDefault()
        e.stopPropagation()
        const dragPathsNow = alreadySelected ? (selNow.length > 0 ? selNow : [entry.path]) : [entry.path]
        if (!alreadySelected) {
          setSelection([entry.path], entry.path, entry.path)
        }
        const ghostLabel =
          dragPathsNow.length === 1 ? basename(dragPathsNow[0]!) : `${dragPathsNow.length} items`
        beginRightDragGesture(
          dragPathsNow,
          e.clientX,
          e.clientY,
          e.currentTarget,
          e.pointerId,
          {
            ghostLabel,
            onActivated: (paths) => setDragPaths(paths),
            onHighlight: highlightDropDest,
            onFinish: ({ active, paths, clientX, clientY, dest }) => {
              clearDragVisuals()
              if (!active) {
                openContextMenu({ x: clientX, y: clientY, paths })
                return
              }
              if (dest) {
                openContextMenu({
                  x: clientX,
                  y: clientY,
                  paths,
                  dropTransfer: { destDir: dest }
                })
              }
            },
            onCancel: () => clearDragVisuals()
          }
        )
        return
      }

      // Left button — Explorer: Shift/Ctrl update selection on press, then the
      // same gesture can drag that set (no release + second click).
      let dragPathsNow: string[]
      if (!e.ctrlKey && !e.shiftKey && alreadySelected) {
        dragPathsNow = selNow.length > 0 ? selNow : [entry.path]
      } else {
        const next = selectionForModifiers(entry, e)
        setSelection(next.paths, next.anchor, next.focused)
        suppressClickRef.current = true
        // Select counts as the first click for Explorer rename timing.
        if (!e.ctrlKey && !e.shiftKey) noteItemClick(entry.path)
        // Ctrl+click toggled this item off — selection-only.
        if (e.ctrlKey && !next.paths.some((p) => samePath(p, entry.path))) return
        dragPathsNow = next.paths
      }

      if (dragPathsNow.length === 0) return

      const ghostLabel =
        dragPathsNow.length === 1 ? basename(dragPathsNow[0]!) : `${dragPathsNow.length} items`

      beginLeftFileDragGesture(
        dragPathsNow,
        e.clientX,
        e.clientY,
        e.currentTarget,
        e.pointerId,
        {
          ghostLabel,
          onActivated: (paths) => {
            cancelDoubleSingleClick()
            setDragPaths(paths)
            suppressClickRef.current = true
          },
          onHighlight: highlightDropDest,
          onDrop: ({ paths, dest, ctrlKey, shiftKey }) => {
            clearDragVisuals()
            const src = paths[0]
            if (!dest || !src) return
            void performTransfer(
              dropOperation(src, dest, ctrlKey, shiftKey),
              paths,
              dest,
              false,
              ctrlKey
            )
          },
          onCancel: () => clearDragVisuals()
        }
      )
    },
    [
      recycleMode,
      renameSource,
      renamingPath,
      tabId,
      setSelection,
      selectionForModifiers,
      setDragPaths,
      highlightDropDest,
      clearDragVisuals,
      openContextMenu,
      performTransfer,
      ensurePaneFocus
    ]
  )

  const onItemMouseDown = useCallback(
    (entry: DirEntry, e: React.MouseEvent): void => {
      if (e.button === 2) return // handled by onItemPointerDown
      if ((e.target as HTMLElement | null)?.closest?.('.item-check')) return
      // Shift/Ctrl selection is applied in pointerdown so the same press can drag.
      if (e.ctrlKey || e.shiftKey) {
        suppressClickRef.current = true
        return
      }
      const selNow =
        useAppStore.getState().tabs.find((t) => t.id === tabId)?.selected ?? []
      if (selNow.some((p) => samePath(p, entry.path))) {
        // defer to click so dragging a multi-selection works
        suppressClickRef.current = false
        return
      }
      // Plain click on unselected: selection already set in pointerdown.
      suppressClickRef.current = true
    },
    [tabId]
  )

  const onItemClick = useCallback(
    (entry: DirEntry, e: React.MouseEvent): void => {
      if ((e.target as HTMLElement | null)?.closest?.('.item-check')) {
        suppressClickRef.current = false
        return
      }
      if (suppressClickRef.current || shouldSuppressClickAfterLeftDrag()) {
        suppressClickRef.current = false
        return
      }
      if (recycleMode || e.ctrlKey || e.shiftKey) {
        cancelDoubleSingleClick()
        selectWithModifiers(entry, e)
        return
      }
      const sel =
        useAppStore.getState().tabs.find((t) => t.id === tabId)?.selected ?? []
      const alreadySelected = sel.some((p) => samePath(p, entry.path))
      const onlyThis =
        alreadySelected && sel.length === 1 && samePath(sel[0]!, entry.path)
      // Explorer: select click, pause, click name again, hover ~500ms → rename.
      // A lone click on an already-selected name only arms (first click).
      if (onlyThis && isNameLabelTarget(e.target)) {
        handleLabelClickForRename(
          entry.path,
          () => startRename(entry.path, 'files'),
          e.clientX,
          e.clientY
        )
        return
      }
      noteItemClick(entry.path)
      selectWithModifiers(entry, e)
    },
    [recycleMode, tabId, selectWithModifiers, startRename]
  )

  const onItemDoubleClick = useCallback(
    (entry: DirEntry): void => {
      cancelDoubleSingleClick()
      if (recycleMode) void restoreFromRecycleBinView([entry.path])
      else void openEntry(entry)
    },
    [recycleMode, restoreFromRecycleBinView, openEntry]
  )

  const onItemContextMenu = useCallback(
    (entry: DirEntry, e: React.MouseEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      cancelDoubleSingleClick()
      if (shouldSuppressContextMenu() || getLiveRightDragSession()) return
      const sel =
        useAppStore.getState().tabs.find((t) => t.id === tabId)?.selected ?? []
      const already = sel.some((p) => samePath(p, entry.path))
      const paths = already ? sel : [entry.path]
      if (!already) setSelection([entry.path], entry.path, entry.path)
      openContextMenu({ x: e.clientX, y: e.clientY, paths })
    },
    [tabId, setSelection, openContextMenu]
  )

  const onItemDragEnd = useCallback((): void => {
    clearDragVisuals()
  }, [clearDragVisuals])

  const onItemDrop = useCallback(
    (entry: DirEntry, e: React.DragEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      setDropHighlight(null)
      const src = dragPaths[0]
      if (entry.kind !== 'dir' || dragPaths.length === 0 || !src) return
      if (dragPaths.some((p) => samePath(p, entry.path) || isUnderPath(entry.path, p))) return
      void performTransfer(
        dropOperation(src, entry.path, e.ctrlKey, e.shiftKey),
        dragPaths,
        entry.path,
        false,
        e.ctrlKey
      )
      setDragPaths([])
    },
    [dragPaths, performTransfer, setDragPaths, setDropHighlight]
  )

  const onBackgroundDrop = useCallback(
    (e: React.DragEvent): void => {
      e.preventDefault()
      setDropHighlight(null)
      const dest = cwdDropPath
      const src = dragPaths[0]
      if (dragPaths.length === 0 || !src || !dest) return
      // dropping into own folder is a no-op for move (real paths only; VF groups use membership)
      if (
        !listing.virtualFolder &&
        dragPaths.every((p) => samePath(parentOf(p) ?? '', dest)) &&
        !e.ctrlKey
      ) {
        return
      }
      void performTransfer(
        dropOperation(src, dest, e.ctrlKey, e.shiftKey),
        dragPaths,
        dest,
        false,
        e.ctrlKey
      )
      setDragPaths([])
    },
    [
      cwdDropPath,
      dragPaths,
      listing.virtualFolder,
      performTransfer,
      setDragPaths,
      setDropHighlight
    ]
  )

  if (!tab) return <div className="fileview" />

  if (listing.offline) {
    return (
      <div className="fileview">
        <div className="fileview-offline">
          <div className="fileview-offline-title">Offline</div>
          <p className="fileview-offline-path" title={listing.path}>
            {listing.path}
          </p>
          <p className="fileview-offline-hint">
            This folder isn’t available right now — common after reboot while encrypted or network
            drives are still mounting. Checking again every few seconds…
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => void useAppStore.getState().refresh()}
          >
            Retry now
          </button>
        </div>
      </div>
    )
  }

  if (listing.error) {
    return (
      <div className="fileview">
        <div className="fileview-empty">{listing.error}</div>
      </div>
    )
  }

  const renameEditor = (entry: DirEntry): JSX.Element => (
    <RenameInput
      name={
        entry.ext.toLowerCase() === 'mfevirtual' || entry.name.toLowerCase().endsWith('.mfevirtual')
          ? displayFileName(entry.name, hideNameExtensions)
          : entry.name
      }
      isDir={entry.kind === 'dir'}
      onSubmit={(v) => void submitRename(v)}
      onCancel={cancelRename}
    />
  )

  const toggleRecycleSort = (key: 'name' | RecycleDetailsColId): void => {
    setRecycleSort((prev) => ({
      key,
      dir: prev.key === key && prev.dir === 'asc' ? 'desc' : 'asc'
    }))
  }
  const recycleSortArrow = (key: 'name' | RecycleDetailsColId): string =>
    recycleSort.key === key ? (recycleSort.dir === 'asc' ? ' ▲' : ' ▼') : ''

  const toggleSort = (key: SortKey): void =>
    setSort({
      key,
      dir: effectiveSort.key === key && effectiveSort.dir === 'asc' ? 'desc' : 'asc'
    })
  const sortArrow = (key: SortKey): string =>
    effectiveSort.key === key ? (effectiveSort.dir === 'asc' ? ' ▲' : ' ▼') : ''
  const virtualMembership = (entryPath: string) => {
    const pf = listing.virtualFolder
    if (!pf) return null
    const eid = pf.entryIdByPathKey[pathKey(entryPath)]
    return eid ? pf.byEntryId[eid] ?? null : null
  }

  return (
    <div className="fileview-pane">
      {viewMode === 'details' && recycleMode && (
        <div
          ref={detailsHeaderRef}
          className="details-header"
          onWheel={onDetailsHeaderWheel}
        >
          <div className="hcell" style={{ width: nameColWidth }}>
            <button className="hlabel" type="button" onClick={() => toggleRecycleSort('name')}>
              Name{recycleSortArrow('name')}
            </button>
            <div
              className="hresize"
              draggable={false}
              onPointerDown={(e) => startRecycleColResize(e, 'name')}
              title="Resize column"
            />
          </div>
          {RECYCLE_DETAILS_COLS.map((c) => (
            <div key={c.id} className="hcell" style={{ width: recycleColWidth(c.id) }}>
              <button className="hlabel" type="button" onClick={() => toggleRecycleSort(c.id)}>
                {c.label}
                {recycleSortArrow(c.id)}
              </button>
              <div
                className="hresize"
                draggable={false}
                onPointerDown={(e) => startRecycleColResize(e, c.id)}
                title="Resize column"
              />
            </div>
          ))}
        </div>
      )}
      {viewMode === 'details' && !recycleMode && (
        <div
          ref={detailsHeaderRef}
          className="details-header"
          onWheel={onDetailsHeaderWheel}
          onContextMenu={(e) => {
            e.preventDefault()
            setHeaderMenu({ x: e.clientX, y: e.clientY })
          }}
          onDragOver={(e) => {
            if (colDrag && e.target === e.currentTarget) {
              e.preventDefault()
              setColDrop('end')
            }
          }}
          onDrop={(e) => {
            if (colDrag) {
              e.preventDefault()
              moveColumn(colDrag, colDrop ?? 'end')
              setColDrag(null)
              setColDrop(null)
            }
          }}
        >
          <div className="hcell" style={{ width: nameColWidth }}>
            <button className="hlabel" onClick={() => toggleSort('name')}>
              Name{sortArrow('name')}
            </button>
            <div
              className="hresize"
              draggable={false}
              onPointerDown={(e) => startColResize(e, 'name')}
              title="Resize column"
            />
          </div>
          {detailsColumns.map((c) => {
            const meta = columnMeta(c.id, adsFieldCatalog, userMetaFieldsCatalog)
            const pinnedSearchFolder = c.id === 'folder'
            return (
              <div
                key={c.id}
                className={`hcell${colDrop === c.id ? ' drop-before' : ''}`}
                style={{ width: colWidth(c.id) }}
                draggable={!pinnedSearchFolder}
                onDragStart={(e) => {
                  if (pinnedSearchFolder) return
                  setColDrag(c.id)
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/x-mfe-column', c.id)
                }}
                onDragEnd={() => {
                  setColDrag(null)
                  setColDrop(null)
                }}
                onDragOver={(e) => {
                  if (pinnedSearchFolder) return
                  if (colDrag && colDrag !== c.id) {
                    e.preventDefault()
                    e.stopPropagation()
                    setColDrop(c.id)
                  }
                }}
                onDrop={(e) => {
                  if (pinnedSearchFolder) return
                  if (colDrag) {
                    e.preventDefault()
                    e.stopPropagation()
                    moveColumn(colDrag, c.id)
                    setColDrag(null)
                    setColDrop(null)
                  }
                }}
              >
                <button className="hlabel" onClick={() => toggleSort(c.id)}>
                  {c.id === 'folder' && virtualFolderMode ? 'Location' : meta.label}
                  {sortArrow(c.id)}
                </button>
                <div
                  className="hresize"
                  draggable={false}
                  onPointerDown={(e) => startColResize(e, c.id)}
                  title="Resize column"
                />
              </div>
            )
          })}
        </div>
      )}
      {headerMenu && !recycleMode && (
        <div
          className="context-menu details-columns-menu"
          style={{ left: headerMenu.x, top: headerMenu.y }}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button className="menu-item" disabled>
            <span className="menu-check">✓</span>Name
          </button>
          {virtualFolderMode ? (
            <button
              className="menu-item"
              role="menuitem"
              onClick={() => {
                setHeaderMenu(null)
                setSort({ key: 'manual', dir: 'asc' })
              }}
            >
              <span className="menu-check">{effectiveSort.key === 'manual' ? '✓' : ''}</span>
              Manual order
            </button>
          ) : null}
          {COLUMN_GROUP_ORDER.map((group) => {
            if (group === 'folderStats' && !showFolderStatistics) return null
            if (group === 'mediaMetadata' && !showMediaMetadataColumns) return null
            if (group === 'adsFields') {
              return (
                <div key={group}>
                  <div className="menu-hint">{COLUMN_GROUP_LABELS[group]}</div>
                  {listingAdsLoading && streamValueMenuNames.length === 0 ? (
                    <button className="menu-item" disabled>
                      Scanning…
                    </button>
                  ) : null}
                  {streamValueMenuNames.map((name) => {
                    const id = adsFieldColumnId(name)
                    return (
                      <button
                        key={id}
                        className="menu-item"
                        onClick={() => toggleColumn(id)}
                        role="menuitem"
                      >
                        <span className="menu-check">
                          {detailsColumns.some((c) => c.id === id) ? '✓' : ''}
                        </span>
                        {adsFieldDisplayLabel(adsFieldCatalog, name)}
                      </button>
                    )
                  })}
                  <button
                    className="menu-item"
                    role="menuitem"
                    title="Add a stream value column…"
                    onClick={() => {
                      setHeaderMenu(null)
                      openDialog({ kind: 'ads-field-column' })
                    }}
                  >
                    <span className="menu-check" />
                    ...
                  </button>
                  <button
                    className="menu-item"
                    role="menuitem"
                    title="Remove saved stream-value columns and custom labels"
                    onClick={clearAdsFieldColumns}
                  >
                    <span className="menu-check" />
                    Clear
                  </button>
                </div>
              )
            }
            if (group === 'userMeta') {
              if (!userMetadataEnabled || userMetaFields.length === 0) return null
              return (
                <div key={group}>
                  <div className="menu-hint">{COLUMN_GROUP_LABELS[group]}</div>
                  {userMetaFields.map((f) => {
                    const id = metaColumnId(f.id) as DetailsColumnId
                    return (
                      <button
                        key={id}
                        className="menu-item"
                        onClick={() => toggleColumn(id)}
                        role="menuitem"
                      >
                        <span className="menu-check">
                          {detailsColumns.some((c) => c.id === id) ? '✓' : ''}
                        </span>
                        {f.name}
                      </button>
                    )
                  })}
                </div>
              )
            }
            const ids = DETAILS_COLUMN_IDS.filter(
              (id) => id !== 'folder' && columnMeta(id, adsFieldCatalog, userMetaFieldsCatalog).group === group
            )
            return (
              <div key={group}>
                <div className="menu-hint">{COLUMN_GROUP_LABELS[group]}</div>
                {ids.map((id) => (
                  <button
                    key={id}
                    className="menu-item"
                    onClick={() => toggleColumn(id)}
                    role="menuitem"
                  >
                    <span className="menu-check">
                      {detailsColumns.some((c) => c.id === id) ? '✓' : ''}
                    </span>
                    {columnMeta(id, adsFieldCatalog, userMetaFieldsCatalog).label}
                  </button>
                ))}
              </div>
            )
          })}
        </div>
      )}
      <div
        ref={setScrollEl}
        className={`fileview${isGrid ? ' fileview-icons' : ''}${overlayMode ? ' fileview-search' : ''}${itemCheckboxes ? ' fileview-item-checks' : ''}${bgDropActive ? ' drop-target' : ''}`}
        data-drag-scroll
        onScroll={onScroll}
        tabIndex={0}
        role={isGrid ? 'grid' : 'listbox'}
        aria-label="Files"
        onMouseDown={(e) => {
          ensurePaneFocus()
          if (e.target === e.currentTarget || (e.target as HTMLElement).dataset['bg'] === '1') {
            if (e.button === 0) startMarquee(e)
            else setSelection([], null, null)
          }
        }}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).dataset['bg'] === '1') {
            e.preventDefault()
            if (shouldSuppressContextMenu() || getLiveRightDragSession()) return
            openContextMenu({ x: e.clientX, y: e.clientY, paths: [] })
          }
        }}
        onDragOver={(e) => {
          if (dragPaths.length > 0 && cwdDropPath) {
            e.preventDefault()
            setDropHighlight(cwdDropPath)
          }
        }}
        onDragLeave={(e) => {
          if (
            e.target === e.currentTarget &&
            dropHighlightPath &&
            cwdDropPath &&
            samePath(dropHighlightPath, cwdDropPath)
          ) {
            setDropHighlight(null)
          }
        }}
        onDrop={onBackgroundDrop}
        data-drop-dir={cwdDropPath || listing.path}
      >
        {entries.length === 0 && !listing.loading && !search.running && !recycleBin.loading && (
          <div className="fileview-empty" data-bg="1">
            {recycleMode
              ? recycleBin.items.length === 0
                ? 'Recycle Bin is empty'
                : 'All items hidden by view filter'
              : searchMode
                ? search.results.length === 0
                  ? (search.message ?? 'No results found')
                  : settings.searchShowHidden
                    ? 'No results found'
                    : 'All results hidden by view filter'
                : 'This folder is empty'}
          </div>
        )}
        {(search.running || recycleBin.loading) && entries.length === 0 && (
          <div className="fileview-empty fileview-empty-progress" data-bg="1">
            {recycleBin.loading ? 'Loading Recycle Bin…' : 'Searching…'}
          </div>
        )}
        {listing.loading && entries.length === 0 && !search.running && !recycleBin.loading && (
          <div className="fileview-empty fileview-empty-progress" data-bg="1">
            Loading folder…
          </div>
        )}
        <div
          style={{
            height: virtualizer.getTotalSize(),
            position: 'relative',
            ...(detailsTableWidth > 0 ? { minWidth: detailsTableWidth } : {})
          }}
          data-bg="1"
        >
          {/*
            flatMap, not map-of-arrays. A nested array becomes an unkeyed
            fragment, matched by row index. Scrolling one row off then remounts
            every still-visible cell and reloads thumbnails that were already shown.
          */}
          {virtualizer.getVirtualItems().flatMap((vRow) => {
            if (spec) {
              const start = vRow.index * columns
              const rowEntries = entries.slice(start, start + columns)
              return rowEntries.map((entry, i) => {
                const iconPx = Math.min(spec.thumb, 48)
                const flags = mediaLibrary.items[entry.path.toLowerCase()]
                const gridName = gridNameFor(entry)
                const hasContentPreview =
                  contentThumbPaths.current.get(entry.path.toLowerCase()) === true
                // XL icons only: hide the label when a poster/strip is shown, unless
                // we have a real stored episode code to display (SxxExx).
                const hideName =
                  noFilenameView &&
                  hasContentPreview &&
                  !(showEpisodeIconLabels && Boolean(episodeIconLabel(flags)))
                return (
                  <FileItemHighlight
                    key={entry.path}
                    tabId={tabId}
                    path={entry.path}
                    isActiveTab={isFocusedSurface}
                  >
                    {({ isSel, isFocus }) => (
                  <div
                    className={`grid-cell${isSel ? ' selected' : ''}${cutSet.has(entry.path.toLowerCase()) ? ' cut' : ''}${entry.isHidden ? ' fs-hidden' : ''}${isFocus ? ' focused' : ''}${dropHighlightPath && samePath(dropHighlightPath, entry.path) ? ' drop-target' : ''}${hideName ? ' no-filename' : ''}${hasContentPreview ? ' has-preview' : ' icon-only'}${virtualMembership(entry.path)?.state === 'missing' || virtualMembership(entry.path)?.state === 'inaccessible' ? ' virtual-missing' : ''}`}
                    style={{
                      top: vRow.start,
                      left: i * spec.cellW,
                      width: spec.cellW - 8,
                      height: spec.cellH - 8
                    }}
                    aria-label={`${entry.name}${gitAriaSuffix(entry)}`}
                    {...(entry.kind === 'dir' ? { 'data-drop-dir': entry.path } : {})}
                    draggable={false}
                    onPointerDown={(e) => onItemPointerDown(entry, e)}
                    onMouseDown={(e) => onItemMouseDown(entry, e)}
                    onClick={(e) => onItemClick(entry, e)}
                    onDoubleClick={() => onItemDoubleClick(entry)}
                    onContextMenu={(e) => onItemContextMenu(entry, e)}
                    onDragEnd={onItemDragEnd}
                    onDragOver={(e) => {
                      if (entry.kind === 'dir' && dragPaths.length > 0) {
                        e.preventDefault()
                        e.stopPropagation()
                        setDropHighlight(entry.path)
                      }
                    }}
                    onDragLeave={() => {
                      if (dropHighlightPath && samePath(dropHighlightPath, entry.path)) {
                        setDropHighlight(null)
                      }
                    }}
                    onDrop={(e) => onItemDrop(entry, e)}
                    title={entry.name}
                  >
                    {itemCheck(entry, isSel)}
                    <div className="cell-thumb">
                      {((entry.kind === 'file' &&
                        !recycleMode &&
                        (isImageExt(entry.ext) || isVideoExt(entry.ext))) ||
                        (mediaMetadataEnabled && !recycleMode && entry.kind === 'dir')) ? (
                        <ThumbImage
                          path={entry.path}
                          mtimeMs={entry.mtimeMs}
                          size={spec.thumb}
                          scrollRoot={scrollEl}
                          fallback={
                            <ItemGlyph
                              path={entry.path}
                              size={iconPx}
                              isDir={entry.kind === 'dir'}
                              overlay={lookupItemAds(entry.path, itemAdsByPath)}
                            />
                          }
                          onHasContent={(has) => noteContentThumb(entry.path, has)}
                        />
                      ) : (
                        <ItemGlyph
                          path={entry.path}
                          size={iconPx}
                          isDir={entry.kind === 'dir'}
                          overlay={lookupItemAds(entry.path, itemAdsByPath)}
                          renaming={
                            renameSource === 'files' &&
                            renamingPath !== null &&
                            samePath(renamingPath, entry.path)
                          }
                        />
                      )}
                      {gitBadge(entry)}
                      {projectionBadge(entry)}
                      {mediaLibrary.isContainer &&
                      !recycleMode &&
                      mediaMetadataEnabled ? (
                        <MediaCardHoverActions entry={entry} watched={flags?.watched} />
                      ) : null}
                    </div>
                    {renameSource === 'files' &&
                    renamingPath !== null &&
                    samePath(renamingPath, entry.path) ? (
                      renameEditor(entry)
                    ) : hideName ? null : (
                      <div className={`cell-name${gridName.title ? ' has-episode-title' : ''}`}>
                        {gridName.code ? (
                          <>
                            <span className="cell-name-primary" title={entry.name}>
                              {gridName.code}
                            </span>
                            {gridName.title ? (
                              <span className="cell-name-episode-title" title={entry.name}>
                                {gridName.title}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <span className="cell-name-primary" title={entry.name}>
                            {gridName.fallback}
                          </span>
                        )}
                        {(recycleMode || searchMode) && viewMode !== 'details' ? (
                          <span className="cell-name-path" title={entry.path}>
                            {searchMode ? (parentOf(entry.path) ?? entry.path) : entry.path}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                    )}
                  </FileItemHighlight>
                )
              })
            }

            const entry = entries[vRow.index]
            if (!entry) return []
            return [
              <FileItemHighlight
                key={entry.path}
                tabId={tabId}
                path={entry.path}
                isActiveTab={isFocusedSurface}
              >
                {({ isSel, isFocus }) => (
              <div
                className={`row${isSel ? ' selected' : ''}${cutSet.has(entry.path.toLowerCase()) ? ' cut' : ''}${entry.isHidden ? ' fs-hidden' : ''}${isFocus ? ' focused' : ''}${dropHighlightPath && samePath(dropHighlightPath, entry.path) ? ' drop-target' : ''}${(() => {
                  const st = virtualMembership(entry.path)?.state
                  return st === 'missing' || st === 'inaccessible' ? ' virtual-missing' : ''
                })()}`}
                style={{ top: vRow.start, height: rowHeight }}
                aria-label={`${entry.name}${gitAriaSuffix(entry)}`}
                {...(entry.kind === 'dir' ? { 'data-drop-dir': entry.path } : {})}
                draggable={false}
                onPointerDown={(e) => onItemPointerDown(entry, e)}
                onMouseDown={(e) => onItemMouseDown(entry, e)}
                onClick={(e) => onItemClick(entry, e)}
                onDoubleClick={() => onItemDoubleClick(entry)}
                onContextMenu={(e) => onItemContextMenu(entry, e)}
                onDragEnd={onItemDragEnd}
                onDragOver={(e) => {
                  if (entry.kind === 'dir' && dragPaths.length > 0) {
                    e.preventDefault()
                    e.stopPropagation()
                    setDropHighlight(entry.path)
                  }
                }}
                onDragLeave={() => {
                  if (dropHighlightPath && samePath(dropHighlightPath, entry.path)) {
                    setDropHighlight(null)
                  }
                }}
                onDrop={(e) => onItemDrop(entry, e)}
              >
                <div
                  className="row-name"
                  style={
                    viewMode === 'details' ? { width: nameColWidth, flex: '0 0 auto' } : undefined
                  }
                >
                  {itemCheck(entry, isSel)}
                  <span className="row-glyph-wrap">
                    <ItemGlyph
                      path={entry.path}
                      size={16}
                      isDir={entry.kind === 'dir'}
                      overlay={lookupItemAds(entry.path, itemAdsByPath)}
                      renaming={
                        renameSource === 'files' &&
                        renamingPath !== null &&
                        samePath(renamingPath, entry.path)
                      }
                    />
                    {gitBadge(entry)}
                    {projectionBadge(entry)}
                    {userMetaIconBadge(entry)}
                  </span>
                  {renameSource === 'files' &&
                  renamingPath !== null &&
                  samePath(renamingPath, entry.path)
                    ? renameEditor(entry)
                    : (
                        <span className="row-name-text" title={entry.name}>
                          <span className="cell-name-primary">{labelFor(entry)}</span>
                          {(recycleMode || searchMode) && viewMode !== 'details' ? (
                            <span className="cell-name-path" title={entry.path}>
                              {searchMode ? (parentOf(entry.path) ?? entry.path) : entry.path}
                            </span>
                          ) : null}
                        </span>
                      )}
                </div>
                {viewMode === 'details' &&
                  recycleMode &&
                  RECYCLE_DETAILS_COLS.map((c) => {
                    const item = recycleByPath.get(entry.path.toLowerCase())
                    const text = recycleDetailCellValue(c.id, entry, item)
                    return (
                      <span
                        key={c.id}
                        className={`col${c.numeric ? ' col-num' : ''}`}
                        style={{ width: recycleColWidth(c.id) }}
                        title={text || undefined}
                      >
                        {text}
                      </span>
                    )
                  })}
                {viewMode === 'details' &&
                  !recycleMode &&
                  detailsColumns.map((c) => {
                    const mem = virtualMembership(entry.path)
                    const text =
                      c.id === 'gitStatus'
                        ? gitStatusCellText(entry)
                        : c.id === 'type' && (mem?.state === 'missing' || mem?.state === 'inaccessible')
                          ? mem.state === 'inaccessible'
                            ? 'Inaccessible'
                            : 'Missing'
                          : c.id === 'type' && isProjectedVf(entry.path)
                            ? `${detailCellValue(c.id, entry, metaByPath[entry.path], showFolderStatistics)} · Projected`
                            : detailCellValue(
                                c.id,
                                entry,
                                metaByPath[entry.path],
                                showFolderStatistics
                              )
                    const raw = metaByPath[entry.path]?.[c.id] ?? ''
                    const metaFieldId = parseMetaColumnFieldId(c.id)
                    const metaField = metaFieldId
                      ? fieldById(userMetaFieldsCatalog, metaFieldId)
                      : undefined
                    const cellBody =
                      c.id === 'itemNoteTodos' && raw
                        ? renderChecklistCell(raw)
                        : c.id === 'mmRatings' && raw
                          ? <MediaMetadataRatingsCell raw={raw} />
                          : c.id === 'mmGenres' && text
                            ? <MediaMetadataGenresCell text={text} />
                          : metaField?.type === 'link'
                          ? text
                            ? (
                                <UserMetadataLinkCell
                                  text={text}
                                  baseDir={linkBaseDirForItem(entry.path, entry.kind === 'dir')}
                                />
                              )
                            : (
                                <UserMetadataTextCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'iconTags'
                            ? (
                                <UserMetadataIconTagsCell
                                  field={metaField}
                                  columnRaw={
                                    raw || formatIconTagsColumnValue(metaField, [])
                                  }
                                  onToggle={(optionId) => {
                                    const encoded =
                                      raw || formatIconTagsColumnValue(metaField, [])
                                    const selected = new Set(
                                      parseIconTagsColumnValue(encoded)
                                        .filter((x) => x.on)
                                        .map((x) => x.id)
                                    )
                                    if (selected.has(optionId)) selected.delete(optionId)
                                    else selected.add(optionId)
                                    const next = selected.size ? [...selected] : null
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'boolean'
                            ? (
                                <UserMetadataBooleanCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'choice'
                            ? (
                                <UserMetadataChoiceCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'date'
                            ? (
                                <UserMetadataDateCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'multiChoice'
                            ? (
                                <UserMetadataMultiChoiceCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                          : metaField?.type === 'text' || metaField?.type === 'number'
                            ? (
                                <UserMetadataTextCell
                                  field={metaField}
                                  text={text}
                                  onCommit={(next) => {
                                    void (async () => {
                                      try {
                                        await call(
                                          api.userMetadata.setMany({
                                            paths: [entry.path],
                                            values: { [metaField.id]: next }
                                          })
                                        )
                                        bumpColumnMeta(entry.path)
                                      } catch (e) {
                                        notify(
                                          e instanceof IpcError ? e.message : String(e),
                                          true
                                        )
                                      }
                                    })()
                                  }}
                                />
                              )
                            : text
                    return (
                      <span
                        key={c.id}
                        className={`col${columnMeta(c.id, adsFieldCatalog, userMetaFieldsCatalog).numeric ? ' col-num' : ''}`}
                        style={{ width: colWidth(c.id) }}
                        title={text || undefined}
                      >
                        {cellBody}
                      </span>
                    )
                  })}
              </div>
                )}
              </FileItemHighlight>
            ]
          })}
        </div>
        {marquee && marquee.w + marquee.h > 0 && (
          <div
            className="marquee"
            style={{ left: marquee.l, top: marquee.t, width: marquee.w, height: marquee.h }}
          />
        )}
        {loadingSurfaceVisible && (
          <div
            className={`fileview-loading-overlay${loadingSurfaceExiting ? ' is-exiting' : ''}`}
            role="status"
            aria-live="polite"
          >
            Loading folder…
          </div>
        )}
      </div>
    </div>
  )
}
