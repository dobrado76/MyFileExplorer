import patchedFs from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import crypto from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { shell } from 'electron'
import { AppError } from '@shared/result'
import type {
  ConflictItem,
  ConflictPolicy,
  ConflictSide,
  CopyResponse,
  DeletePermanentResponse,
  EntryKind,
  MoveResponse,
  OpIssue,
  ResolveIssuesRequest,
  ResolveIssuesResponse,
  TrashResponse,
  FileOpPlanRequest,
  FileOpPlanResponse,
  FileOpPlanRow,
  TransferOptions
} from '@shared/schemas/fs'
import { classifyOpIssue, resolveIssueDecision, shouldQueueNameConflict } from '@shared/opIssues'
import {
  formatRemoteLocation,
  parseRemoteLocation,
  remoteBasename,
  remoteJoin,
  remoteParentPath
} from '@shared/remotePaths'
import { isVolumeRootPath, samePath } from '@shared/paths'
import {
  isVirtualFolderDocumentPath,
  isVirtualFolderExt,
  nextRealFolderName,
  realFolderStemBlockedByVirtualFolder,
  virtualFolderDocumentStemBlocked,
  virtualFolderProjectedMountPath,
  virtualFolderStemFromFileName
} from '@shared/virtualFolder'
import { isSameOrUnder, isStrictlyInside, pathKey } from '../security/paths'
import { requireAbsolute, pathExists } from './list'
import { deletePathWin32Permanent, recyclePathWin32Robust } from './trashWin32'
import {
  emitFsChanged,
  muteWatchers,
  releaseWatchersAffecting,
  suspendWatching,
  resumeWatching
} from './watch'
import { appErrorFromFsFailure } from './fsErrors'
import { beginOp, type OpReporter } from './opProgress'
import { logMain } from '../logging'
import { copyHostFileTimes } from './adsWin32'
import { pathIsNtfs } from './drives'
import { pathIsReadOnly } from './winAttrs'
import { relocateVidThumbCacheFrames } from '../thumbs/vidCache'

const require = createRequire(import.meta.url)

/**
 * Electron patches `node:fs` so an `.asar` file behaves like a directory.
 * File-manager operations must always see the physical filesystem; otherwise
 * copying an Electron app walks inside app.asar/default_app.asar and then fails
 * with "Invalid package" or "not found in …asar" (the archive is one file).
 *
 * `original-fs` is an Electron builtin. Resolve it from the executable so a
 * bundled `require` cannot fall through to the patched module.
 */
function loadPhysicalFs(): typeof patchedFs {
  const read = (req: NodeRequire): typeof patchedFs | null => {
    try {
      return req('original-fs') as typeof patchedFs
    } catch {
      return null
    }
  }
  if (process.versions.electron) {
    const fromExe = read(createRequire(process.execPath))
    if (fromExe) return fromExe
    const fromHere = read(require)
    if (fromHere) return fromHere
    logMain(
      'warn',
      'original-fs could not be loaded; .asar packages are copied with asar support turned off for that file'
    )
    return patchedFs
  }
  return read(require) ?? patchedFs
}

const fs: typeof patchedFs = loadPhysicalFs()
const fsp = fs.promises
/** True when this process has no unpatched fs and `.asar` reads need `process.noAsar`. */
const fsIsPatched = fs === patchedFs

function isAsarArchivePath(filePath: string): boolean {
  return path.basename(filePath).toLowerCase().endsWith('.asar')
}

/**
 * Electron's own default app, and the unpacked release archive, are not project
 * files. Opening them lists names that exist only inside the archive.
 * Copy leaves these exact paths out. Any other `.asar` is still copied as one file.
 */
const OMITTED_COPY_ARCHIVE_TAILS = [
  ['node_modules', 'electron', 'dist', 'resources', 'default_app.asar'],
  ['release', 'win-unpacked', 'resources', 'default_app.asar'],
  ['release', 'win-unpacked', 'resources', 'app.asar']
] as const

function isOmittedCopyArchive(filePath: string): boolean {
  const parts = filePath.replace(/[\\/]+/g, '/').split('/').filter(Boolean)
  return OMITTED_COPY_ARCHIVE_TAILS.some((tail) => {
    if (parts.length < tail.length) return false
    const start = parts.length - tail.length
    return tail.every((seg, i) => parts[start + i]!.toLowerCase() === seg)
  })
}

function withAsarBypass<T>(fn: () => Promise<T>): Promise<T> {
  if (!fsIsPatched) return fn()
  const proc = process as NodeJS.Process & { noAsar?: boolean }
  const prev = proc.noAsar === true
  proc.noAsar = true
  return fn().finally(() => {
    proc.noAsar = prev
  })
}

/** Keep listings from refreshing for the whole copy/move, not just the first 1.5s. */
const OP_MUTE_MS = 3_600_000

/** Drop a WinFsp projection before rename/delete so the sibling mount does not block the op. */
async function unprojectVirtualFolderIfNeeded(documentPath: string): Promise<void> {
  if (process.platform !== 'win32' || !isVirtualFolderDocumentPath(documentPath)) return
  let mountPath: string | null
  try {
    const { projectionUnmountRobust } = await import('../virtualFolder/projectionClient')
    const res = await projectionUnmountRobust(documentPath)
    mountPath = res.mountPath
  } catch {
    try {
      const { projectionUnmountBestEffort } = await import('../virtualFolder/projectionClient')
      await projectionUnmountBestEffort(documentPath)
    } catch {
      /* ignore */
    }
    mountPath = virtualFolderProjectedMountPath(documentPath)
  }
  // After a successful unmount WinFsp sometimes leaves an empty directory stub;
  // without the .mfevirtual peer, MFE would list it as a normal folder with a mount glyph.
  await removeEmptyProjectedMountStub(mountPath)
}

async function removeEmptyProjectedMountStub(mountPath: string | null): Promise<void> {
  if (!mountPath) return
  try {
    const { projectionListMounts } = await import('../virtualFolder/projectionClient')
    const mounts = await projectionListMounts()
    if (mounts.some((m) => samePath(m.mountPath, mountPath) && m.active)) return
  } catch {
    /* service down — still try stub cleanup */
  }
  try {
    const st = await fsp.lstat(mountPath)
    if (!st.isDirectory()) return
    const entries = await fsp.readdir(mountPath)
    if (entries.length > 0) return
    await fsp.rmdir(mountPath)
  } catch {
    /* still mounted, busy, or already gone */
  }
}

type CopyTreeOpts = {
  discover?: boolean
  verify?: boolean
  preserveTimestamps?: boolean
  preserveAds?: boolean
  /**
   * When set, a failure of one child is recorded and the rest of the folder
   * still copies. The destination folder this call creates is not a conflict.
   */
  issues?: OpIssue[]
  /** realpath keys already being copied (junction / symlink cycles). */
  walkReal?: string[]
  /** realpath of the top-level folder this copy is writing. */
  outputRoot?: string
  /** Copy only: do not write the known-bad Electron archives. */
  omitPackingArchives?: boolean
}

function isSameFolderCopy(sources: string[], destinationDir: string): boolean {
  const dest = requireAbsolute(destinationDir)
  return sources.every((raw) => samePath(path.dirname(requireAbsolute(raw)), dest))
}

function defaultPlanConflictPolicy(
  op: 'copy' | 'move',
  sources: string[],
  destinationDir: string
): ConflictPolicy {
  if (op === 'copy' && isSameFolderCopy(sources, destinationDir)) return 'rename'
  return 'fail'
}

function winDriveOf(p: string): string | null {
  const m = /^([a-zA-Z]:)/.exec(p.replace(/\//g, '\\'))
  return m ? m[1]!.toUpperCase() : null
}

function summarizeSourceDirs(sources: string[]): string {
  if (sources.length === 0) return ''
  const parents = [...new Set(sources.map((s) => path.dirname(requireAbsolute(s))))]
  if (parents.length === 1) return parents[0]!
  return `${parents.length} locations`
}

function moveVolumeFlags(
  sources: string[],
  dest: string
): { crossVolumeMove: boolean; sameVolumeRenameOnly: boolean } {
  const destDrive = winDriveOf(dest)
  let crossVolumeMove = false
  for (const src of sources) {
    const abs = requireAbsolute(src)
    const sd = winDriveOf(abs)
    if (sd && destDrive && sd !== destDrive) {
      crossVolumeMove = true
      break
    }
  }
  return { crossVolumeMove, sameVolumeRenameOnly: !crossVolumeMove }
}

async function digestFile(filePath: string): Promise<Buffer> {
  const hash = crypto.createHash('sha256')
  await pipeline(
    fs.createReadStream(filePath),
    new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk as Buffer)
        cb()
      }
    })
  )
  return hash.digest()
}

async function verifyCopiedFile(
  source: string,
  target: string,
  sourceDigest?: Buffer
): Promise<void> {
  const expected = sourceDigest ?? (await digestFile(source))
  const actual = await digestFile(target)
  if (!expected.equals(actual)) {
    await fsp.rm(target, { force: true }).catch(() => undefined)
    throw new AppError(
      'io',
      'Copy verification failed — destination does not match source',
      'The incomplete destination file was removed.'
    )
  }
}

async function stripAlternateStreams(filePath: string): Promise<void> {
  if (!pathIsNtfs(filePath)) return
  const { listStreams, deleteStream } = await import('./adsWin32')
  for (const s of listStreams(filePath)) {
    deleteStream(filePath, s.name)
  }
}

async function enrichDeletePlanWarnings(paths: string[]): Promise<string[]> {
  const warnings: string[] = []
  let readonlyCount = 0
  for (const raw of paths.slice(0, 100)) {
    try {
      if (pathIsReadOnly(requireAbsolute(raw))) readonlyCount++
    } catch {
      /* ignore */
    }
  }
  if (readonlyCount > 0) {
    warnings.push(
      `${readonlyCount} item${readonlyCount === 1 ? '' : 's'} marked read-only — delete may fail or require elevation.`
    )
  }
  try {
    const { ensureStatusForPath } = await import('../git/cache')
    const first = paths[0]
    if (!first) return warnings
    const { inRepo, status } = await ensureStatusForPath(first)
    if (!inRepo || !status) return warnings
    const root = status.info.rootPath.replace(/\\/g, '/').toLowerCase()
    let tracked = 0
    for (const raw of paths) {
      const abs = requireAbsolute(raw).replace(/\\/g, '/').toLowerCase()
      if (!abs.startsWith(root)) continue
      const rel = abs.slice(root.length).replace(/^\//, '')
      const row = status.paths.find((p) => p.relativePath.replace(/\\/g, '/').toLowerCase() === rel)
      if (row && row.workingTree !== 'ignored' && row.staged !== 'ignored') tracked++
    }
    if (tracked > 0) {
      warnings.push(
        `${tracked} path${tracked === 1 ? '' : 's'} in this selection are tracked by Git.`
      )
    }
  } catch {
    /* git optional */
  }
  return warnings
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Yield the Electron main thread often during bulk copy/move/delete so
 * list/thumb/preview IPC is not starved (same courtesy as liveWalk, D15/D28).
 * Sync work (SetFileTime, ADS strip) between awaits otherwise freezes the UI.
 */
const OP_YIELD_MS = 12
let lastOpYieldMs = 0

async function maybeYieldMain(): Promise<void> {
  const now = Date.now()
  if (now - lastOpYieldMs < OP_YIELD_MS) return
  lastOpYieldMs = now
  await yieldEventLoop()
}

async function ensureLocalDir(dir: string): Promise<void> {
  if (dir.toLowerCase().startsWith('mfe-remote://')) return
  await fsp.mkdir(dir, { recursive: true }).catch((e: unknown) => {
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code: string }).code : ''
    if ((code === 'EPERM' || code === 'EEXIST') && fs.existsSync(dir)) return
    throw e
  })
}

const IMAGE_DIM_EXTS = new Set([
  'jpg',
  'jpeg',
  'jfif',
  'png',
  'gif',
  'webp',
  'bmp',
  'tif',
  'tiff',
  'tga',
  'avif',
  'heic',
  'heif'
])

export async function makeDirectory(parent: string, name: string): Promise<{ path: string }> {
  const dir = requireAbsolute(parent)
  if (dir.toLowerCase().startsWith('mfe-remote://')) {
    const { remoteMkdir } = await import('../remote/sessionPool')
    return { path: await remoteMkdir(dir, name) }
  }
  let folderName = name
  try {
    const siblings = await fsp.readdir(dir)
    if (
      siblings.some((s) => s.toLowerCase() === name.toLowerCase()) ||
      realFolderStemBlockedByVirtualFolder(name, siblings)
    ) {
      folderName = nextRealFolderName(name, siblings)
    }
  } catch {
    /* mkdir will surface errors */
  }
  const target = path.join(dir, folderName)
  await fsp.mkdir(target)
  return { path: target }
}

export async function createFile(parent: string, name: string): Promise<{ path: string }> {
  const dir = requireAbsolute(parent)
  const target = path.join(dir, name)
  const handle = await fsp.open(target, 'wx')
  await handle.close()
  return { path: target }
}

function joinName(dir: string, name: string): string {
  if (dir.toLowerCase().startsWith('mfe-remote://')) {
    const loc = parseRemoteLocation(dir)
    const joined = loc ? remoteJoin(loc.remotePath, name) : null
    if (!loc || !joined) throw new AppError('validation', 'Invalid name')
    return formatRemoteLocation(loc.connectionId, joined)
  }
  return path.join(dir, name)
}

function entryBasename(p: string): string {
  if (p.toLowerCase().startsWith('mfe-remote://')) {
    const loc = parseRemoteLocation(p)
    return loc ? remoteBasename(loc.remotePath) : path.basename(p)
  }
  return path.basename(p)
}

export async function renameEntry(
  p: string,
  newName: string,
  policy: ConflictPolicy = 'fail'
): Promise<{ path: string }> {
  const source = requireAbsolute(p)
  if (source.toLowerCase().startsWith('mfe-remote://')) {
    return renameRemoteEntry(source, newName, policy)
  }
  const parent = path.dirname(source)
  let target = path.join(parent, newName)
  if (target === source) return { path: source }
  // Allow case-only renames on Windows (target "exists" as the same file).
  const caseOnly = process.platform === 'win32' && target.toLowerCase() === source.toLowerCase()

  // Keep Virtual Folder stems unique vs sibling folders/files (and vice versa).
  if (!caseOnly) {
    let siblings: string[]
    try {
      siblings = await fsp.readdir(parent)
    } catch {
      siblings = []
    }
    const ignore = [path.basename(source)]
    if (isVirtualFolderDocumentPath(source) || isVirtualFolderExt(newName)) {
      const stem = virtualFolderStemFromFileName(newName)
      if (virtualFolderDocumentStemBlocked(stem, siblings, { ignoreNames: ignore })) {
        if (policy === 'rename') {
          const { nextVirtualFolderFileName } = await import('@shared/virtualFolder')
          const free = nextVirtualFolderFileName(stem, siblings, { ignoreNames: ignore })
          target = path.join(parent, free)
        } else if (policy === 'skip') {
          return { path: source }
        } else {
          throw new AppError(
            'conflict',
            `"${stem}" already exists as a folder or Virtual Folder`,
            'Choose a different name.'
          )
        }
      }
    } else {
      let isDirSrc = false
      try {
        isDirSrc = (await fsp.stat(source)).isDirectory()
      } catch {
        /* rename surfaces not-found */
      }
      if (isDirSrc && realFolderStemBlockedByVirtualFolder(newName, siblings, { ignoreNames: ignore })) {
        if (policy === 'rename') {
          target = path.join(parent, nextRealFolderName(newName, siblings, { ignoreNames: ignore }))
        } else if (policy === 'skip') {
          return { path: source }
        } else {
          throw new AppError(
            'conflict',
            `"${newName}" conflicts with an existing Virtual Folder`,
            'Choose a different name.'
          )
        }
      }
    }
  }

  if (!caseOnly && (await pathExists(target))) {
    if (policy === 'skip') return { path: source }
    if (policy === 'rename') {
      target = path.join(parent, await uniqueTargetName(parent, newName))
    } else if (policy === 'replace') {
      let srcDir = false
      let dstDir = false
      try {
        srcDir = (await fsp.stat(source)).isDirectory()
        dstDir = (await fsp.stat(target)).isDirectory()
      } catch {
        /* rename / merge will surface not-found */
      }
      if (srcDir && dstDir) {
        releaseWatchersAffecting([source, target])
        muteWatchers(400)
        const progress = beginOp('relocate', 1, 'Merging…')
        progress.pulse(source)
        const heartbeat = setInterval(() => progress.pulse(source), 500)
        try {
          await mergeDirectoryInto(source, target)
          progress.tick(target)
          progress.finish()
          return { path: target }
        } catch (e) {
          progress.fail()
          throw await appErrorFromFsFailure(e, { action: 'rename', path: source, isDir: true })
        } finally {
          clearInterval(heartbeat)
        }
      }
      await fsp.rm(target, { recursive: true, force: true })
    } else {
      throw new AppError('conflict', `"${newName}" already exists`, 'Choose a different name.')
    }
  }

  let isDir = false
  try {
    isDir = (await fsp.stat(source)).isDirectory()
  } catch {
    /* rename will surface not-found */
  }

  // Drop our own directory watches on this tree — they hold the folder open.
  releaseWatchersAffecting([source])
  muteWatchers(400)

  // In-place OS projection mounts a sibling folder; unmount before rename or the
  // document move leaves a stale mount (and stem clash with the old mount name).
  await unprojectVirtualFolderIfNeeded(source)

  const progress = beginOp('relocate', 1, 'Renaming…')
  progress.pulse(source)
  const heartbeat = setInterval(() => progress.pulse(source), 500)
  try {
    await fsp.rename(source, target)
    if (!isDir) {
      await relocateVidThumbCacheFrames(source, target)
    }
    progress.tick(target)
    progress.finish()
    return { path: target }
  } catch (e) {
    progress.fail()
    throw await appErrorFromFsFailure(e, { action: 'rename', path: source, isDir })
  } finally {
    clearInterval(heartbeat)
  }
}

async function renameRemoteEntry(
  source: string,
  newName: string,
  policy: ConflictPolicy
): Promise<{ path: string }> {
  const loc = parseRemoteLocation(source)
  if (!loc) throw new AppError('validation', 'Not a remote location')
  const parentRemote = remoteParentPath(loc.remotePath) ?? '/'
  const destRemote = remoteJoin(parentRemote, newName)
  if (!destRemote) throw new AppError('validation', 'Invalid name')
  let finalName = newName
  const target = formatRemoteLocation(loc.connectionId, destRemote)
  if (target.toLowerCase() === source.toLowerCase()) return { path: source }
  if (await pathExists(target)) {
    if (policy === 'skip') return { path: source }
    if (policy === 'rename') {
      const parentUri = formatRemoteLocation(loc.connectionId, parentRemote)
      finalName = await uniqueTargetName(parentUri, newName)
    } else if (policy === 'replace') {
      const { remoteDelete } = await import('../remote/sessionPool')
      await remoteDelete(target)
    } else {
      throw new AppError('conflict', `"${newName}" already exists`, 'Choose a different name.')
    }
  }
  const { remoteRename } = await import('../remote/sessionPool')
  return { path: await remoteRename(source, finalName) }
}

function isExdevError(e: unknown): boolean {
  return Boolean(
    e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'EXDEV'
  )
}

function isNotFoundError(e: unknown): boolean {
  return Boolean(
    e && typeof e === 'object' && 'code' in e && (e as { code: string }).code === 'ENOENT'
  )
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * Move/copy `from` onto existing `to` without deleting `to` first.
 * Stages to a sibling temp, moves dest aside, then renames into place.
 * On failure, restores dest and leaves the prior file recoverable.
 */
async function stageThenReplace(from: string, to: string, fromDir: boolean): Promise<void> {
  const parent = path.dirname(to)
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const base = path.basename(to)
  const temp = path.join(parent, `.mfe-partial-${token}-${base}`)
  const backup = path.join(parent, `.mfe-bak-${token}-${base}`)

  let stagedByRename = false
  try {
    await fsp.rename(from, temp)
    stagedByRename = true
  } catch (e) {
    if (!isExdevError(e)) {
      throw await appErrorFromFsFailure(e, { action: 'rename', path: from, isDir: fromDir })
    }
    await copyTree(from, temp, null)
  }

  let destAside = false
  try {
    try {
      await fsp.rename(to, backup)
      destAside = true
    } catch (e) {
      if (!isNotFoundError(e)) throw e
      /* dest disappeared after lstat — installing the staged item is still safe */
    }
    await fsp.rename(temp, to)
  } catch (e) {
    const rollbackErrors: unknown[] = []
    const recoveryPaths: string[] = []

    if (destAside) {
      try {
        await fsp.rename(backup, to)
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
        recoveryPaths.push(backup)
      }
    }
    if (stagedByRename) {
      try {
        await fsp.rename(temp, from)
      } catch (rollbackError) {
        // `temp` is now the only copy of the incoming item. Never delete it.
        rollbackErrors.push(rollbackError)
        recoveryPaths.push(temp)
      }
    } else {
      await fsp.rm(temp, { recursive: true, force: true }).catch(() => undefined)
    }

    const primary = await appErrorFromFsFailure(e, {
      action: 'rename',
      path: from,
      isDir: fromDir
    })
    if (rollbackErrors.length === 0) throw primary

    const recoveryList = recoveryPaths.map((p) => `"${p}"`).join(', ')
    const rollbackDetail = rollbackErrors.map(errorMessage).join('; ')
    const recoveryError = new AppError(
      primary.code,
      `${primary.message} Rollback also failed: ${rollbackDetail}. Recovery data was retained at ${recoveryList}.`,
      `Do not delete the recovery path${recoveryPaths.length === 1 ? '' : 's'}; close programs using the files, then move the retained data back manually.`,
      recoveryPaths[0],
      primary.lockers
    )
    recoveryError.cause = new AggregateError([e, ...rollbackErrors], 'Replace and rollback failed')
    throw recoveryError
  }

  await fsp.rm(backup, { recursive: true, force: true }).catch(() => undefined)
  if (!stagedByRename) {
    await deleteTree(from, null)
  }
}

/** Explorer-style folder merge: move children into dest, then remove the empty source. */
export async function mergeDirectoryInto(source: string, target: string): Promise<void> {
  const src = requireAbsolute(source)
  const dest = requireAbsolute(target)
  if (src.toLowerCase() === dest.toLowerCase()) return
  if (isSameOrUnder(dest, src)) {
    throw new AppError('validation', 'Cannot merge a folder into itself')
  }
  let names: string[]
  try {
    names = await fsp.readdir(src)
  } catch (e) {
    throw await appErrorFromFsFailure(e, { action: 'rename', path: src, isDir: true })
  }
  for (const name of names) {
    const from = path.join(src, name)
    const to = path.join(dest, name)
    let fromDir: boolean
    try {
      fromDir = (await fsp.lstat(from)).isDirectory()
    } catch (e) {
      throw await appErrorFromFsFailure(e, { action: 'rename', path: from, isDir: false })
    }
    let toExists = false
    let toDir = false
    try {
      const st = await fsp.lstat(to)
      toExists = true
      toDir = st.isDirectory()
    } catch {
      /* dest child missing — rename into place */
    }
    if (toExists && fromDir && toDir) {
      await mergeDirectoryInto(from, to)
      continue
    }
    if (!toExists) {
      try {
        await fsp.rename(from, to)
      } catch (e) {
        if (!isExdevError(e)) {
          throw await appErrorFromFsFailure(e, { action: 'rename', path: from, isDir: fromDir })
        }
        await copyTree(from, to, null)
        await deleteTree(from, null)
      }
      continue
    }
    // Dest exists (file or kind mismatch): staged replace — never rm dest first.
    await stageThenReplace(from, to, fromDir)
  }
  try {
    await fsp.rmdir(src)
  } catch (e) {
    throw await appErrorFromFsFailure(e, { action: 'rename', path: src, isDir: true })
  }
}

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    return (await fsp.lstat(p)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Prepare destination for Replace: Explorer merges folder→folder (keeps dest identity + ADS);
 * otherwise remove the existing target so the incoming item can take its place.
 * Returns true when a dir→dir merge was applied (caller should not copy/move again for move;
 * for copy, caller still runs copyTree into the kept dest).
 */
async function prepareReplaceTarget(
  source: string,
  target: string,
  mode: 'copy' | 'move'
): Promise<'merged-move' | 'merge-copy' | 'cleared' | 'absent'> {
  if (!(await pathExists(target))) return 'absent'
  const srcDir = await pathIsDirectory(source)
  const dstDir = await pathIsDirectory(target)
  if (srcDir && dstDir) {
    if (mode === 'move') {
      await mergeDirectoryInto(source, target)
      return 'merged-move'
    }
    return 'merge-copy'
  }
  await fsp.rm(target, { recursive: true, force: true })
  return 'cleared'
}

/** Generate "name (2).ext", "name (3).ext", … that does not exist in dir. */
export async function uniqueTargetName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name)
  const base = name.slice(0, name.length - ext.length)
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base} (${i})${ext}`
    if (!(await pathExists(joinName(dir, candidate)))) return candidate
  }
  throw new AppError('io', 'Could not find a unique name')
}

async function readConflictSide(filePath: string): Promise<ConflictSide> {
  const p = requireAbsolute(filePath)
  if (p.toLowerCase().startsWith('mfe-remote://')) {
    const { remoteStat } = await import('../remote/sessionPool')
    const { remoteBasename, parseRemoteLocation } = await import('@shared/remotePaths')
    const st = await remoteStat(p)
    const name = remoteBasename(parseRemoteLocation(p)?.remotePath ?? '') || p
    const ext = path.extname(name).replace(/^\./, '').toLowerCase()
    return {
      path: p,
      kind: st?.kind === 'dir' ? 'dir' : st?.kind === 'file' ? 'file' : null,
      size: st?.size ?? 0,
      mtimeMs: st?.mtimeMs ?? 0,
      birthtimeMs: 0,
      ext,
      width: null,
      height: null
    }
  }
  const ext = path.extname(p).replace(/^\./, '').toLowerCase()
  let kind: EntryKind | null = null
  let size = 0
  let mtimeMs = 0
  let birthtimeMs = 0
  try {
    const st = await fsp.stat(p)
    kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file'
    size = st.isDirectory() ? 0 : st.size
    mtimeMs = st.mtimeMs
    birthtimeMs = st.birthtimeMs
  } catch {
    // leave zeros / null
  }

  let width: number | null = null
  let height: number | null = null
  if (kind === 'file' && ext === 'hdr') {
    try {
      const handle = await fsp.open(p, 'r')
      let buf: Buffer
      try {
        buf = Buffer.alloc(16 * 1024)
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
        buf = buf.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
      const { parseHdrHeader } = await import('../preview/hdr')
      const header = parseHdrHeader(buf)
      width = header?.width ?? null
      height = header?.height ?? null
    } catch {
      // ignore probe failures
    }
  } else if (kind === 'file' && IMAGE_DIM_EXTS.has(ext)) {
    try {
      const { default: sharp } = await import('sharp')
      const bytes = await fsp.readFile(p)
      const meta = await sharp(bytes, {
        failOn: 'none',
        limitInputPixels: 512 * 1024 * 1024
      }).metadata()
      width = meta.width ?? null
      height = meta.height ?? null
    } catch {
      // ignore probe failures
    }
  }

  return { path: p, kind, size, mtimeMs, birthtimeMs, ext, width, height }
}

export async function checkConflicts(
  sources: string[],
  destinationDir: string,
  targets?: string[]
): Promise<{ conflicts: string[]; items: ConflictItem[] }> {
  const dest = requireAbsolute(destinationDir)
  const involvesRemote =
    dest.toLowerCase().startsWith('mfe-remote://') ||
    sources.some((s) => s.toLowerCase().startsWith('mfe-remote://'))

  const remotePaths = involvesRemote ? await import('@shared/remotePaths') : null
  const remotePool = involvesRemote ? await import('../remote/sessionPool') : null

  const conflicts: string[] = []
  const items: ConflictItem[] = []
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i]!
    const sourcePath = requireAbsolute(s)
    const srcRemote = sourcePath.toLowerCase().startsWith('mfe-remote://')
    const name = srcRemote
      ? remotePaths!.remoteBasename(
          remotePaths!.parseRemoteLocation(sourcePath)?.remotePath ?? ''
        ) || 'file'
      : path.basename(sourcePath)

    let destPath: string
    if (targets?.[i]) {
      destPath = requireAbsolute(targets[i]!)
    } else if (dest.toLowerCase().startsWith('mfe-remote://')) {
      const loc = remotePaths!.parseRemoteLocation(dest)
      const joined = remotePaths!.remoteJoin(loc?.remotePath ?? '/', name)
      if (!loc || !joined) continue
      destPath = remotePaths!.formatRemoteLocation(loc.connectionId, joined)
    } else {
      destPath = path.join(dest, name)
    }

    const exists = dest.toLowerCase().startsWith('mfe-remote://')
      ? (await remotePool!.remoteStatKind(destPath)) != null
      : await pathExists(destPath)
    if (!exists) continue
    conflicts.push(targets?.[i] ? entryBasename(destPath) : name)
    const [source, destination] = await Promise.all([
      readConflictSide(sourcePath),
      readConflictSide(destPath)
    ])
    items.push({ name, source, destination })
  }
  return { conflicts, items }
}

function assertTransferLegal(source: string, dest: string): void {
  if (isSameOrUnder(dest, source)) {
    throw new AppError('validation', 'Cannot copy or move a folder into itself')
  }
}

type TransferPlanItem =
  | { source: string; target: string }
  | { skip: string }
  | { conflict: true; source: string; target: string }

function plannedWork(plan: TransferPlanItem[]): Array<{ source: string; target: string }> {
  return plan.filter(
    (item): item is { source: string; target: string } => !('skip' in item) && !('conflict' in item)
  )
}

function nodeErrno(e: unknown): string | null {
  if (e && typeof e === 'object' && 'code' in e && typeof (e as { code: unknown }).code === 'string') {
    return (e as { code: string }).code
  }
  return null
}

async function mtimeMsOf(p: string): Promise<number | undefined> {
  try {
    return (await fsp.stat(p)).mtimeMs
  } catch {
    return undefined
  }
}

async function toIssue(
  e: unknown,
  action: 'copy' | 'move' | 'delete',
  source: string,
  dest?: string,
  isDir?: boolean
): Promise<OpIssue> {
  const mapped =
    e instanceof AppError ? e : await appErrorFromFsFailure(e, { action, path: source, isDir })
  const kind = classifyOpIssue(mapped.code, nodeErrno(e))
  let sourceMtimeMs: number | undefined
  let destMtimeMs: number | undefined
  if (kind === 'name_conflict') {
    sourceMtimeMs = await mtimeMsOf(source)
    if (dest) destMtimeMs = await mtimeMsOf(dest)
  }
  return {
    kind,
    code: mapped.code,
    source,
    dest,
    message: mapped.message,
    sourceMtimeMs,
    destMtimeMs,
    ...(mapped.lockers && mapped.lockers.length > 0 ? { lockers: mapped.lockers } : {})
  }
}

function isCancelled(e: unknown): boolean {
  return e instanceof AppError && e.code === 'cancelled'
}

async function planTransfer(
  sources: string[],
  destinationDir: string,
  policy: ConflictPolicy,
  progress?: OpReporter | null
): Promise<TransferPlanItem[]> {
  const dest = requireAbsolute(destinationDir)
  const items: TransferPlanItem[] = []
  for (let i = 0; i < sources.length; i++) {
    progress?.throwIfCancelled()
    await maybeYieldMain()
    const raw = sources[i]!
    const source = requireAbsolute(raw)
    assertTransferLegal(source, dest)
    const name = path.basename(source)
    let target = path.join(dest, name)
    if (target === source && policy === 'rename') {
      // "copy here" duplicates as "name (2)"
      target = path.join(dest, await uniqueTargetName(dest, name))
      items.push({ source, target })
      continue
    }
    if (isStrictlyInside(target, source) || target === source) {
      items.push({ skip: source })
      continue
    }
    if (await pathExists(target)) {
      if (shouldQueueNameConflict(policy, true)) {
        items.push({ conflict: true, source, target })
        continue
      }
      if (policy === 'skip') {
        items.push({ skip: source })
        continue
      }
      if (policy === 'rename') {
        target = path.join(dest, await uniqueTargetName(dest, name))
      }
      // 'replace': folder→folder merges into the existing dest (Explorer); files still overwrite
    }
    items.push({ source, target })
  }
  return items
}

/** Count files (and empty directories) under paths — used as progress work units. */
async function countWorkUnits(roots: string[], progress?: OpReporter | null): Promise<number> {
  let n = 0
  const stack = [...roots]
  const seen = new Set<string>()
  while (stack.length > 0) {
    progress?.throwIfCancelled()
    await maybeYieldMain()
    const p = stack.pop()!
    const key = p.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    let st: Stats
    try {
      st = await fsp.lstat(p)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      let ents: Dirent[]
      try {
        ents = await fsp.readdir(p, { withFileTypes: true })
      } catch {
        n++
        continue
      }
      if (ents.length === 0) {
        n++
        continue
      }
      for (const e of ents) {
        if (e.isDirectory()) stack.push(path.join(p, e.name))
        else n++
      }
    } else {
      n++
    }
    if (progress && n > 0 && n % 250 === 0) progress.pulse(p)
  }
  return Math.max(n, 1)
}

/** Stream copies for files at/above this size so the status bar can show bytes. */
const LARGE_FILE_COPY_BYTES = 8 * 1024 * 1024

async function copyFileWithProgress(
  source: string,
  target: string,
  size: number,
  progress: OpReporter | null,
  displayName: string,
  opts?: Pick<CopyTreeOpts, 'verify' | 'preserveTimestamps' | 'preserveAds'>
): Promise<void> {
  progress?.throwIfCancelled()
  const preserveTimestamps = opts?.preserveTimestamps !== false
  const preserveAds = opts?.preserveAds !== false
  const verify = opts?.verify === true
  /** True when body was written without CopyFile (streams / writeFile) — ADS must be copied. */
  let needsAdsCopy = false

  const finishFile = async (): Promise<void> => {
    if (preserveTimestamps) copyHostFileTimes(source, target)
    if (!preserveAds) {
      await stripAlternateStreams(target)
    } else if (needsAdsCopy && process.platform === 'win32') {
      const { copyStreams } = await import('./adsWin32')
      await copyStreams(source, target)
    }
    progress?.tick(displayName)
    // Timestamps/ADS are sync native — yield so UI IPC can run between files.
    await maybeYieldMain()
  }

  // Versioned NTFS image → non-ADS volume: write tip as the file body
  // (keep latest edit; pristine original + VER_* history cannot travel).
  try {
    const { tipBytesForNonAdsDest } = await import('./imageEdit')
    const tip = await tipBytesForNonAdsDest(source, target)
    if (tip) {
      // Tip write is the whole body on a non-ADS volume — do not copyStreams.
      if (!progress || tip.length < LARGE_FILE_COPY_BYTES) {
        await fsp.writeFile(target, tip)
        if (verify) {
          const tipDigest = crypto.createHash('sha256').update(tip).digest()
          await verifyCopiedFile(source, target, tipDigest)
        }
        await finishFile()
        return
      }
      progress.reportBytes(0, tip.length, displayName)
      await fsp.writeFile(target, tip)
      if (verify) {
        const tipDigest = crypto.createHash('sha256').update(tip).digest()
        await verifyCopiedFile(source, target, tipDigest)
      }
      progress.reportBytes(tip.length, tip.length, displayName)
      await finishFile()
      return
    }
  } catch {
    /* fall through to normal copy */
  }

  const streamCopy = async (report: boolean): Promise<void> => {
    const sourceHash = verify ? crypto.createHash('sha256') : null
    let copied = 0
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        try {
          progress?.throwIfCancelled()
        } catch (e) {
          cb(e instanceof Error ? e : new Error(String(e)))
          return
        }
        const buf = chunk as Buffer
        sourceHash?.update(buf)
        if (report) {
          copied += buf.length
          progress?.reportBytes(copied, size, displayName)
        }
        cb(null, chunk)
      }
    })
    try {
      await pipeline(fs.createReadStream(source), counter, fs.createWriteStream(target))
    } catch (e) {
      await fsp.rm(target, { force: true }).catch(() => undefined)
      if (e instanceof AppError && e.code === 'cancelled') throw e
      throw e
    }
    if (sourceHash) await verifyCopiedFile(source, target, sourceHash.digest())
  }

  if (!progress || size < LARGE_FILE_COPY_BYTES) {
    if (verify) {
      needsAdsCopy = true
      await streamCopy(false)
    } else {
      await fsp.copyFile(source, target)
    }
    await finishFile()
    return
  }

  needsAdsCopy = true
  progress.reportBytes(0, size, displayName)
  await streamCopy(true)
  progress.reportBytes(size, size, displayName)
  await finishFile()
}

/** mkdir the copy destination. An existing real directory is the folder we are filling, not a collision. */
async function ensureCopyDir(target: string): Promise<void> {
  try {
    await fsp.mkdir(target, { recursive: true })
  } catch (e) {
    const code = nodeErrno(e)
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EISDIR') {
      try {
        const st = await fsp.lstat(target)
        // A junction/symlink must not be written through — that is some other folder.
        if (st.isDirectory() && !st.isSymbolicLink()) return
      } catch {
        /* report the original mkdir error */
      }
    }
    throw e
  }
}

/** True when `child` is the folder this copy is writing, or lives inside it. */
function isThisCopyOutput(child: string, target: string): boolean {
  return samePath(child, target) || isStrictlyInside(child, target)
}

/** Copy/move mutes watchers for the whole op. Bypass that so the new folder shows up immediately. */
const announcedDirParents = new Map<string, number>()
function announceDirParent(childPath: string): void {
  const parent = path.dirname(childPath)
  if (!parent || samePath(parent, childPath)) return
  const key = parent.toLowerCase()
  const now = Date.now()
  const last = announcedDirParents.get(key) ?? 0
  if (last !== 0 && now - last < 400) return
  announcedDirParents.set(key, now)
  emitFsChanged(parent, { bypassMute: true })
}

/** Junction targets from readlink often carry `\\?\` or `\??\` prefixes Node will not link. */
function normalizeLinkTarget(link: string): string {
  let t = link.trim()
  if (t.startsWith('\\\\?\\UNC\\')) t = '\\\\' + t.slice(8)
  else if (t.startsWith('\\\\?\\')) t = t.slice(4)
  else if (t.startsWith('\\??\\UNC\\')) t = '\\\\' + t.slice(8)
  else if (t.startsWith('\\??\\')) t = t.slice(4)
  if (t.length > 3 && (t.endsWith('\\') || t.endsWith('/'))) t = t.slice(0, -1)
  return t
}

async function readCopyEntries(source: string): Promise<Dirent[]> {
  try {
    return await fsp.readdir(source, { withFileTypes: true })
  } catch (e) {
    const code = nodeErrno(e)
    if (code !== 'ENOTDIR' && code !== 'EINVAL' && code !== 'ENOENT') throw e
    if (process.platform !== 'win32') throw e
    if (source.startsWith('\\\\?\\') || source.startsWith('\\\\')) throw e
    return fsp.readdir(`\\\\?\\${source}`, { withFileTypes: true })
  }
}

async function noteCopyChildFailure(
  e: unknown,
  source: string,
  target: string,
  isDir: boolean,
  progress: OpReporter | null,
  issues: OpIssue[] | undefined
): Promise<void> {
  if (isCancelled(e)) throw e
  const notDir =
    nodeErrno(e) === 'ENOTDIR' ||
    (e instanceof Error && /^ENOTDIR(?:\b|:|,)/i.test(e.message.trim()))
  if (isDir && notDir) {
    try {
      const st = await fsp.stat(source)
      if (st.isDirectory()) {
        // Last-resort native directory copy. A readable folder must not be
        // rejected as "not a directory" by one of our metadata/path stages.
        await fsp.cp(source, target, {
          recursive: true,
          force: true,
          errorOnExist: false,
          preserveTimestamps: true
        })
        logMain('warn', `Copy recovered from ENOTDIR with native folder copy: ${source} -> ${target}`)
        announceDirParent(target)
        progress?.tick(source)
        return
      }
    } catch (fallbackError) {
      if (isCancelled(fallbackError)) throw fallbackError
      e = fallbackError
    }
  }
  if (!issues) throw e
  if (e instanceof Error) {
    const detail = e as NodeJS.ErrnoException
    logMain(
      'warn',
      `Copy item failed: ${detail.code ?? 'unknown'} ${detail.syscall ?? ''} ${source} -> ${target}: ${detail.message}`
    )
  }
  issues.push(await toIssue(e, 'copy', source, target, isDir))
  progress?.tick(source)
}

async function finishCopiedDirectory(
  source: string,
  target: string,
  copyOpts: Pick<CopyTreeOpts, 'preserveTimestamps' | 'preserveAds'>
): Promise<void> {
  try {
    if (copyOpts.preserveTimestamps !== false) copyHostFileTimes(source, target)
    if (copyOpts.preserveAds !== false && process.platform === 'win32') {
      const { copyStreams } = await import('./adsWin32')
      await copyStreams(source, target)
    }
  } catch {
    // The folder's files are already copied. A timestamp or stream miss is not a failed copy.
  }
}

/** Copy a directory tree. `source` may be a junction; readdir follows it. Cycles are skipped. */
async function copyDirectoryBody(
  source: string,
  target: string,
  progress: OpReporter | null,
  opts?: CopyTreeOpts
): Promise<boolean> {
  const discover = opts?.discover !== false
  const copyOpts = {
    verify: opts?.verify,
    preserveTimestamps: opts?.preserveTimestamps,
    preserveAds: opts?.preserveAds
  }
  const stack = opts?.walkReal ?? []
  let pushed: string | null = null
  try {
    let real: string | null = null
    try {
      real = await fsp.realpath(source)
    } catch {
      real = null
    }
    if (real) {
      const key = pathKey(real)
      const out = opts?.outputRoot
      if (
        stack.includes(key) ||
        (out != null && (samePath(real, out) || isStrictlyInside(real, out)))
      ) {
        return true
      }
      stack.push(key)
      pushed = key
    }

    try {
      await ensureCopyDir(target)
    } catch (e) {
      await noteCopyChildFailure(e, source, target, true, progress, opts?.issues)
      return false
    }
    announceDirParent(target)
    let outputRoot = opts?.outputRoot
    if (!outputRoot) {
      try {
        outputRoot = await fsp.realpath(target)
      } catch {
        outputRoot = target
      }
    }

    let ents: Dirent[]
    try {
      ents = await readCopyEntries(source)
    } catch (e) {
      if (isCancelled(e)) throw e
      await noteCopyChildFailure(e, source, target, true, progress, opts?.issues)
      return false
    }
    const childOpts: CopyTreeOpts = { ...opts, walkReal: stack, outputRoot, discover }
    if (ents.length === 0) {
      if (discover) progress?.addToTotal(1, source)
      await finishCopiedDirectory(source, target, copyOpts)
      progress?.tick(source)
      await maybeYieldMain()
      return true
    }
    const files: string[] = []
    const dirs: string[] = []
    for (const e of ents) {
      if (opts?.omitPackingArchives && isOmittedCopyArchive(path.join(source, e.name))) continue
      // A patched fs reports *.asar as a directory. It is one archive file.
      if (isAsarArchivePath(e.name) || e.isSymbolicLink()) files.push(e.name)
      else if (e.isDirectory()) dirs.push(e.name)
      else files.push(e.name)
    }
    if (discover && files.length > 0) progress?.addToTotal(files.length, source)
    const copyNamed = async (name: string, asDir: boolean): Promise<void> => {
      progress?.throwIfCancelled()
      await maybeYieldMain()
      const childSource = path.join(source, name)
      const childTarget = path.join(target, name)
      if (
        isThisCopyOutput(childSource, target) ||
        isStrictlyInside(childTarget, childSource) ||
        isStrictlyInside(target, childSource)
      ) {
        return
      }
      try {
        await copyTree(childSource, childTarget, progress, {
          ...childOpts,
          discover: asDir ? discover : false
        })
      } catch (e) {
        await noteCopyChildFailure(e, childSource, childTarget, asDir, progress, opts?.issues)
      }
    }
    for (const name of files) await copyNamed(name, false)
    for (const name of dirs) await copyNamed(name, true)
    await finishCopiedDirectory(source, target, copyOpts)
    await maybeYieldMain()
    return true
  } finally {
    if (pushed) {
      const at = stack.lastIndexOf(pushed)
      if (at >= 0) stack.splice(at, 1)
    }
  }
}

async function copyTree(
  source: string,
  target: string,
  progress: OpReporter | null,
  opts?: CopyTreeOpts
): Promise<boolean> {
  progress?.throwIfCancelled()
  if (opts?.omitPackingArchives && isOmittedCopyArchive(source)) {
    progress?.tick(source)
    return true
  }
  const copyOpts = {
    verify: opts?.verify,
    preserveTimestamps: opts?.preserveTimestamps,
    preserveAds: opts?.preserveAds
  }
  let st: Stats
  try {
    st = await fsp.lstat(source)
  } catch (e) {
    throw await appErrorFromFsFailure(e, { action: 'copy', path: source, isDir: false })
  }

  // Never walk inside an asar archive. Electron's patched fs lists it as a
  // folder (default_app.asar/octicon, …) and then refuses to write those paths.
  if (isAsarArchivePath(source)) {
    try {
      await withAsarBypass(async () => {
        let size = st.isFile() ? st.size : 0
        if (!st.isFile()) {
          try {
            const real = await fsp.lstat(source)
            if (real.isFile()) size = real.size
          } catch {
            /* copyFile still writes the archive bytes */
          }
        }
        await copyFileWithProgress(source, target, size, progress, source, copyOpts)
      })
      return true
    } catch (e) {
      if (isCancelled(e)) throw e
      await noteCopyChildFailure(e, source, target, false, progress, opts?.issues)
      return false
    }
  }

  // A directory junction is still a folder. Recreate the link when that works.
  // If it does not, copy the files. Never report ENOTDIR for a folder we can read.
  // Do not follow a link into the folder this copy is writing.
  if (st.isSymbolicLink()) {
    let link: string
    try {
      link = normalizeLinkTarget(await fsp.readlink(source))
    } catch {
      link = ''
    }
    let dirLink = st.isDirectory()
    if (!dirLink) {
      try {
        dirLink = (await fsp.stat(source)).isDirectory()
      } catch {
        dirLink = false
      }
    }
    if (link) {
      try {
        await fsp.symlink(
          link,
          target,
          dirLink ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'
        )
        if (dirLink) announceDirParent(target)
        progress?.tick(source)
        return true
      } catch (e) {
        if (isCancelled(e)) throw e
      }
    }
    if (dirLink) return copyDirectoryBody(source, target, progress, opts)
    try {
      const followed = await fsp.stat(source)
      await copyFileWithProgress(source, target, followed.size, progress, source, copyOpts)
      return true
    } catch (e2) {
      await noteCopyChildFailure(e2, source, target, false, progress, opts?.issues)
      return false
    }
  }

  if (st.isDirectory()) return copyDirectoryBody(source, target, progress, opts)

  try {
    await copyFileWithProgress(source, target, st.size, progress, source, copyOpts)
    return true
  } catch (e) {
    const code = nodeErrno(e)
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'EPERM') {
      try {
        if ((await fsp.stat(source)).isDirectory()) {
          return copyDirectoryBody(source, target, progress, opts)
        }
      } catch {
        /* report the copy error below */
      }
    }
    const wrapped = await appErrorFromFsFailure(e, { action: 'copy', path: source, isDir: false })
    await noteCopyChildFailure(wrapped, source, target, false, progress, opts?.issues)
    return false
  }
}

async function deleteTree(target: string, progress: OpReporter | null): Promise<void> {
  progress?.throwIfCancelled()
  let st: Stats
  try {
    st = await fsp.lstat(target)
  } catch (e) {
    throw await appErrorFromFsFailure(e, { action: 'delete', path: target, isDir: false })
  }

  if (st.isDirectory()) {
    let ents: string[]
    try {
      ents = await fsp.readdir(target)
    } catch (e) {
      throw await appErrorFromFsFailure(e, { action: 'delete', path: target, isDir: true })
    }
    for (const name of ents) {
      progress?.throwIfCancelled()
      await maybeYieldMain()
      await deleteTree(path.join(target, name), progress)
    }
    try {
      await fsp.rmdir(target)
    } catch (e) {
      throw await appErrorFromFsFailure(e, { action: 'delete', path: target, isDir: true })
    }
    if (ents.length === 0) progress?.tick(target)
    return
  }

  try {
    progress?.pulse(target)
    await fsp.unlink(target)
    progress?.tick(target)
  } catch (e) {
    throw await appErrorFromFsFailure(e, { action: 'delete', path: target, isDir: false })
  }
}

async function verifyPathDeleted(target: string, isDir: boolean): Promise<void> {
  // SMB servers can acknowledge an unlink before the directory enumeration
  // reflects it. Give the server a short window, but never report success if
  // the path is still present after that window.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.lstat(target)
    } catch (e) {
      if (nodeErrno(e) === 'ENOENT') return
      throw await appErrorFromFsFailure(e, { action: 'delete', path: target, isDir })
    }
    await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
  }
  throw new AppError(
    'io',
    `Could not permanently delete the ${isDir ? 'folder' : 'file'} because it still exists.`,
    'The NAS may have rejected the delete or may still be processing it. Refresh and try again.'
  )
}

function isNasRecyclePath(rawPath: string): boolean {
  const p = rawPath.toLowerCase()
  if (p.startsWith('mfe-remote://')) return false
  return rawPath
    .replace(/\\/g, '/')
    .split('/')
    .some((part) => part.toLowerCase() === '@recycle')
}

async function copyWithRemotes(
  sources: string[],
  destinationDir: string,
  policy: ConflictPolicy
): Promise<CopyResponse> {
  const {
    remoteUploadFile,
    remoteDownloadFile,
    remoteStatKind
  } = await import('../remote/sessionPool')
  const { parseRemoteLocation, formatRemoteLocation, remoteJoin, remoteBasename } =
    await import('@shared/remotePaths')
  const { app } = await import('electron')
  const scratchRoot = path.join(app.getPath('userData'), 'remote-transfer-scratch')
  await fsp.mkdir(scratchRoot, { recursive: true })

  const copied: string[] = []
  const skipped: string[] = []
  const issues: OpIssue[] = []
  const progress = beginOp('copy', sources.length, 'Transferring…')
  try {
    for (const source of sources) {
      progress.throwIfCancelled()
      const name = source.toLowerCase().startsWith('mfe-remote://')
        ? remoteBasename(parseRemoteLocation(source)?.remotePath ?? '') || 'file'
        : path.basename(source)
      progress.pulse(source)
      try {
        const destIsRemote = destinationDir.toLowerCase().startsWith('mfe-remote://')
        const srcIsRemote = source.toLowerCase().startsWith('mfe-remote://')

        if (destIsRemote) {
          const destUri = remoteJoin(
            parseRemoteLocation(destinationDir)?.remotePath ?? '/',
            name
          )
          const destFull = formatRemoteLocation(
            parseRemoteLocation(destinationDir)!.connectionId,
            destUri!
          )
          const exists = (await remoteStatKind(destFull)) != null
          if (exists && policy === 'skip') {
            skipped.push(source)
            progress.tick(source)
            continue
          }
          if (exists && policy === 'fail') {
            issues.push({
              kind: 'name_conflict',
              code: 'conflict',
              source,
              dest: destFull,
              message: `"${name}" already exists on the remote`
            })
            progress.tick(source)
            continue
          }
          if (exists && policy === 'replace') {
            const { remoteDelete } = await import('../remote/sessionPool')
            await remoteDelete(destFull)
          }

          if (srcIsRemote) {
            const tmp = path.join(scratchRoot, `${Date.now()}-${name}`)
            const kind = await remoteStatKind(source)
            if (kind === 'dir') {
              throw new AppError(
                'not-allowed',
                'Folder transfer between remotes is not supported yet — download then upload'
              )
            }
            await remoteDownloadFile(source, tmp)
            try {
              copied.push(await remoteUploadFile(tmp, destinationDir, name))
            } finally {
              await fsp.rm(tmp, { force: true }).catch(() => undefined)
            }
          } else {
            const st = await fsp.stat(source)
            if (st.isDirectory()) {
              throw new AppError(
                'not-allowed',
                'Uploading folders is not supported yet — zip locally or upload files'
              )
            }
            copied.push(await remoteUploadFile(source, destinationDir, name))
          }
        } else if (srcIsRemote) {
          const target = path.join(destinationDir, name)
          if (await pathExists(target)) {
            if (policy === 'skip') {
              skipped.push(source)
              progress.tick(source)
              continue
            }
            if (policy === 'fail') {
              issues.push({
                kind: 'name_conflict',
                code: 'conflict',
                source,
                dest: target,
                message: `"${name}" already exists`,
                sourceMtimeMs: await mtimeMsOf(source),
                destMtimeMs: await mtimeMsOf(target)
              })
              progress.tick(source)
              continue
            }
            if (policy === 'replace') {
              await fsp.rm(target, { recursive: true, force: true })
            }
          }
          const kind = await remoteStatKind(source)
          if (kind === 'dir') {
            throw new AppError(
              'not-allowed',
              'Downloading remote folders is not supported yet — download files individually'
            )
          }
          await remoteDownloadFile(source, target)
          copied.push(target)
        }
        progress.tick(source)
      } catch (e) {
        if (isCancelled(e)) throw e
        issues.push(await toIssue(e, 'copy', source))
        progress.tick(source)
      }
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    if (isCancelled(e)) return { copied, skipped, issues, aborted: 'cancelled' }
    throw e
  }
  return { copied, skipped, issues }
}

export async function copyEntries(
  sources: string[],
  destinationDir: string,
  policy: ConflictPolicy,
  transferOpts?: TransferOptions
): Promise<CopyResponse> {
  const dest = requireAbsolute(destinationDir)
  const absSources = sources.map((s) => requireAbsolute(s))
  const destRemote = dest.toLowerCase().startsWith('mfe-remote://')
  const anyRemote = destRemote || absSources.some((s) => s.toLowerCase().startsWith('mfe-remote://'))
  if (anyRemote) {
    return copyWithRemotes(absSources, dest, policy)
  }

  const progress = beginOp('copy', absSources.length, 'Copying…')
  muteWatchers(OP_MUTE_MS)
  releaseWatchersAffecting([dest])
  const copied: string[] = []
  const skipped: string[] = []
  const issues: OpIssue[] = []
  let fatal = false
  try {
    const plan = await planTransfer(sources, destinationDir, policy, progress)
    for (const item of plan) {
      if ('skip' in item) skipped.push(item.skip)
    }
    progress.setTotal(plannedWork(plan).length)
    for (const item of plan) {
      progress.throwIfCancelled()
      if ('skip' in item) continue
      await maybeYieldMain()
      if (isOmittedCopyArchive(item.source)) {
        skipped.push(item.source)
        if (!('conflict' in item)) progress.tick(item.source)
        continue
      }
      if (fatal) {
        const src = item.source
        const dest = item.target
        issues.push({
          kind: 'fatal',
          code: 'io',
          source: src,
          dest,
          message: 'Stopped because the destination is full or missing'
        })
        continue
      }
      if ('conflict' in item) {
        issues.push({
          kind: 'name_conflict',
          code: 'conflict',
          source: item.source,
          dest: item.target,
          message: `"${path.basename(item.source)}" already exists in destination`,
          sourceMtimeMs: await mtimeMsOf(item.source),
          destMtimeMs: await mtimeMsOf(item.target)
        })
        continue
      }
      let isDir = false
      try {
        isDir = (await fsp.stat(item.source)).isDirectory()
      } catch {
        /* ignore */
      }
      try {
        if (policy === 'replace') {
          await prepareReplaceTarget(item.source, item.target, 'copy')
        }
        releaseWatchersAffecting([item.target])
        const wrote = await copyTree(item.source, item.target, progress, {
          verify: transferOpts?.verify,
          preserveTimestamps: transferOpts?.preserveTimestamps,
          preserveAds: transferOpts?.preserveAds,
          omitPackingArchives: true,
          issues
        })
        if (wrote) copied.push(item.target)
      } catch (e) {
        if (isCancelled(e)) throw e
        const issue = await toIssue(e, 'copy', item.source, item.target, isDir)
        issues.push(issue)
        if (issue.kind === 'fatal' && transferOpts?.continueOnRecoverable !== true) fatal = true
      }
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    if (isCancelled(e)) return { copied, skipped, issues, aborted: 'cancelled' }
    throw e
  }
  return { copied, skipped, issues, aborted: fatal ? 'fatal' : undefined }
}

async function relocateOne(
  source: string,
  target: string,
  progress: OpReporter | null,
  opts?: {
    destReady?: boolean
    watchesHeld?: boolean
    totalIncludesThis?: boolean
    transfer?: TransferOptions
    /** Child failures are recorded here and the rest of the folder still copies. */
    issueSink?: OpIssue[]
  }
): Promise<void> {
  progress?.throwIfCancelled()
  if (source === target) {
    progress?.tick(source)
    return
  }
  const caseOnly =
    process.platform === 'win32' && source.toLowerCase() === target.toLowerCase()
  if (!opts?.destReady && !caseOnly && (await pathExists(target))) {
    throw new AppError('conflict', `"${path.basename(target)}" already exists`)
  }
  if (!opts?.destReady) await ensureLocalDir(path.dirname(target))
  if (!opts?.watchesHeld) {
    releaseWatchersAffecting([source])
    muteWatchers(400)
  }

  try {
    await fsp.rename(source, target)
    await relocateVidThumbCacheFrames(source, target)
    try {
      const moved = await fsp.lstat(target)
      if (moved.isDirectory() || moved.isSymbolicLink()) {
        announceDirParent(target)
        announceDirParent(source)
      }
    } catch {
      /* the end of the move still reloads */
    }
    progress?.tick(target)
    return
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? (e as { code: string }).code : ''
    if (code !== 'EXDEV') {
      let isDir = false
      try {
        isDir = (await fsp.lstat(source)).isDirectory()
      } catch {
        /* ignore */
      }
      throw await appErrorFromFsFailure(e, { action: 'move', path: source, isDir })
    }
  }

  // Cross-volume: copy then delete. Same-volume rename above is one syscall per item.
  let isDir = false
  try {
    isDir = (await fsp.lstat(source)).isDirectory()
  } catch {
    /* ignore */
  }
  if (isDir && progress) {
    const counted = await countWorkUnits([source], progress)
    if (opts?.totalIncludesThis) {
      if (counted > 1) progress.addToTotal(counted - 1, source)
    } else {
      progress.setTotal(counted, source)
      progress.setDone(0, source)
    }
    const heartbeat = setInterval(() => progress.pulse(source), 500)
    try {
      const before = opts?.issueSink?.length ?? 0
      const wrote = await copyTree(source, target, progress, {
        discover: false,
        verify: opts?.transfer?.verify,
        preserveTimestamps: opts?.transfer?.preserveTimestamps,
        preserveAds: opts?.transfer?.preserveAds,
        issues: opts?.issueSink
      })
      if (!wrote || (opts?.issueSink && opts.issueSink.length > before)) return
    } finally {
      clearInterval(heartbeat)
    }
  } else {
    const before = opts?.issueSink?.length ?? 0
    const wrote = await copyTree(source, target, progress, {
      discover: !opts?.totalIncludesThis,
      verify: opts?.transfer?.verify,
      preserveTimestamps: opts?.transfer?.preserveTimestamps,
      preserveAds: opts?.transfer?.preserveAds,
      issues: opts?.issueSink
    })
    if (!wrote || (opts?.issueSink && opts.issueSink.length > before)) return
  }
  await deleteTree(source, null)
}

/** Move each path to an exact destination (used for undo/redo of moves & renames). */
export async function relocateEntries(
  pairs: { from: string; to: string }[]
): Promise<{ moved: string[] }> {
  const moved: string[] = []
  const progress = beginOp('relocate', pairs.length, 'Moving…')
  suspendWatching()
  muteWatchers(OP_MUTE_MS)
  try {
    for (let i = 0; i < pairs.length; i++) {
      progress.throwIfCancelled()
      await maybeYieldMain()
      const pair = pairs[i]!
      const source = requireAbsolute(pair.from)
      const target = requireAbsolute(pair.to)
      if (!(await pathExists(source))) {
        throw new AppError('not-found', `Not found: ${source}`)
      }
      assertTransferLegal(source, path.dirname(target))
      await relocateOne(source, target, progress, {
        watchesHeld: true,
        totalIncludesThis: true
      })
      moved.push(target)
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    throw e
  } finally {
    resumeWatching()
  }
  return { moved }
}

export async function moveEntries(
  sources: string[],
  destinationDir: string,
  policy: ConflictPolicy,
  transferOpts?: TransferOptions
): Promise<MoveResponse> {
  const dest = requireAbsolute(destinationDir)
  const absSources = sources.map((s) => requireAbsolute(s))
  const anyRemote =
    dest.toLowerCase().startsWith('mfe-remote://') ||
    absSources.some((s) => s.toLowerCase().startsWith('mfe-remote://'))

  if (anyRemote) {
    // Cross-scheme move = copy then delete source (no native rename).
    const { copied, skipped, issues, aborted } = await copyWithRemotes(absSources, dest, policy)
    const { remoteDelete } = await import('../remote/sessionPool')
    const moves: { from: string; to: string }[] = []
    const moved: string[] = []
    let copyIdx = 0
    for (const source of absSources) {
      if (skipped.includes(source)) continue
      if (issues.some((i) => i.source === source)) continue
      const target = copied[copyIdx++]
      if (!target) continue
      moved.push(target)
      moves.push({ from: source, to: target })
      try {
        if (source.toLowerCase().startsWith('mfe-remote://')) {
          await remoteDelete(source)
        } else {
          await fsp.rm(source, { recursive: true, force: true })
        }
      } catch (e) {
        issues.push(await toIssue(e, 'move', source, target))
      }
    }
    return { moved, moves, skipped, issues, aborted }
  }

  const progress = beginOp('move', absSources.length, 'Moving…')
  suspendWatching()
  muteWatchers(OP_MUTE_MS)
  const moved: string[] = []
  const moves: { from: string; to: string }[] = []
  const skipped: string[] = []
  const issues: OpIssue[] = []
  let fatal = false
  try {
    const plan = await planTransfer(sources, destinationDir, policy, progress)
    for (const item of plan) {
      if ('skip' in item) skipped.push(item.skip)
    }
    await ensureLocalDir(dest)
    progress.setTotal(plannedWork(plan).length)
    for (const item of plan) {
      progress.throwIfCancelled()
      if ('skip' in item) continue
      if (fatal) {
        issues.push({
          kind: 'fatal',
          code: 'io',
          source: item.source,
          dest: item.target,
          message: 'Stopped because the destination is full or missing'
        })
        continue
      }
      if ('conflict' in item) {
        issues.push({
          kind: 'name_conflict',
          code: 'conflict',
          source: item.source,
          dest: item.target,
          message: `"${path.basename(item.source)}" already exists in destination`,
          sourceMtimeMs: await mtimeMsOf(item.source),
          destMtimeMs: await mtimeMsOf(item.target)
        })
        continue
      }
      await maybeYieldMain()
      try {
        if (policy === 'replace') {
          const prep = await prepareReplaceTarget(item.source, item.target, 'move')
          if (prep === 'merged-move') {
            progress.tick(item.target)
            moved.push(item.target)
            moves.push({ from: item.source, to: item.target })
            continue
          }
        }
        const beforeIssues = issues.length
        await relocateOne(item.source, item.target, progress, {
          destReady: true,
          watchesHeld: true,
          totalIncludesThis: true,
          transfer: transferOpts,
          issueSink: issues
        })
        if (issues.length === beforeIssues) {
          moved.push(item.target)
          moves.push({ from: item.source, to: item.target })
        }
      } catch (e) {
        if (isCancelled(e)) throw e
        const issue = await toIssue(e, 'move', item.source, item.target)
        issues.push(issue)
        if (issue.kind === 'fatal' && transferOpts?.continueOnRecoverable !== true) fatal = true
      }
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    if (isCancelled(e)) return { moved, moves, skipped, issues, aborted: 'cancelled' }
    throw e
  } finally {
    resumeWatching()
  }
  return { moved, moves, skipped, issues, aborted: fatal ? 'fatal' : undefined }
}

type RemovedFileForStatsPatch = {
  path: string
  size: number
  ext: string
}

async function patchStatsForSuccessfulRemoves(
  candidates: RemovedFileForStatsPatch[],
  succeeded: string[]
): Promise<string[]> {
  if (candidates.length === 0 || succeeded.length === 0) return []
  const ok = new Set(succeeded.map((p) => p.toLowerCase()))
  const files = candidates.filter((f) => ok.has(f.path.toLowerCase()))
  if (files.length === 0) return []
  try {
    const { patchFolderStatsAfterFileRemoval } = await import('./folderStats')
    return await patchFolderStatsAfterFileRemoval(files)
  } catch {
    return []
  }
}

export async function trashEntries(paths: string[]): Promise<TrashResponse> {
  const issues: OpIssue[] = []
  const absolute: string[] = []
  for (const raw of paths) {
    const p = requireAbsolute(raw)
    if (isVolumeRootPath(p)) continue
    if (p.toLowerCase().startsWith('mfe-remote://')) {
      issues.push({
        kind: 'not_allowed',
        code: 'not-allowed',
        source: p,
        message: 'Recycle Bin is not available on remote repositories — use permanent Delete'
      })
      continue
    }
    absolute.push(p)
  }

  // Start progress before exists/stat scans so 1K+ Del shows the status bar immediately.
  const progress = beginOp('trash', Math.max(absolute.length, 1), 'Moving to Recycle Bin…')
  suspendWatching()
  muteWatchers(8000)

  const trashed: string[] = []
  const statsFiles: RemovedFileForStatsPatch[] = []
  try {
    for (const p of absolute) {
      progress.throwIfCancelled()
      await maybeYieldMain()
      progress.pulse(p)
      if (!(await pathExists(p))) {
        issues.push({
          kind: 'not_found',
          code: 'not-found',
          source: p,
          message: `Not found: ${p}`
        })
        progress.tick(p)
        continue
      }
      try {
        const st = await fsp.lstat(p)
        if (!st.isDirectory()) {
          const ext = path.extname(path.basename(p)).replace(/^\./, '').toLowerCase()
          statsFiles.push({ path: p, size: st.size, ext })
        }
      } catch {
        /* missing mid-flight — recycle path handles it */
      }
      try {
        await unprojectVirtualFolderIfNeeded(p)
        if (process.platform === 'win32') {
          try {
            await recyclePathWin32Robust(p)
          } catch (e) {
            if (e instanceof AppError && e.code === 'validation') throw e
            if (!fs.existsSync(p)) {
              trashed.push(p)
              progress.tick(p)
              continue
            }
            await new Promise<void>((r) => setTimeout(r, 40))
            await recyclePathWin32Robust(p)
          }
        } else {
          await shell.trashItem(p)
        }
        trashed.push(p)
        progress.tick(p)
      } catch (e) {
        if (isCancelled(e)) throw e
        issues.push(await toIssue(e, 'delete', p))
        progress.tick(p)
      }
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    if (isCancelled(e)) return { trashed, issues, aborted: 'cancelled' }
    throw e
  } finally {
    muteWatchers(8000)
    resumeWatching()
  }
  const patchedStatsPaths = await patchStatsForSuccessfulRemoves(statsFiles, trashed)
  return { trashed, issues, ...(patchedStatsPaths.length > 0 ? { patchedStatsPaths } : {}) }
}

export async function deletePermanently(paths: string[]): Promise<DeletePermanentResponse> {
  const absolute: string[] = []
  for (const raw of paths) {
    const p = requireAbsolute(raw)
    if (isVolumeRootPath(p)) continue
    absolute.push(p)
  }
  const remotes = absolute.filter((p) => p.toLowerCase().startsWith('mfe-remote://'))
  const locals = absolute.filter((p) => !p.toLowerCase().startsWith('mfe-remote://'))
  const deleted: string[] = []
  const issues: OpIssue[] = []
  const statsFiles: RemovedFileForStatsPatch[] = []
  if (remotes.length > 0) {
    const { remoteDelete } = await import('../remote/sessionPool')
    const progress = beginOp('delete', remotes.length, 'Deleting…')
    try {
      for (const p of remotes) {
        progress.throwIfCancelled()
        progress.pulse(p)
        try {
          await remoteDelete(p)
          deleted.push(p)
        } catch (e) {
          if (isCancelled(e)) throw e
          issues.push(await toIssue(e, 'delete', p))
        }
        progress.tick(p)
      }
      progress.finish()
    } catch (e) {
      progress.fail()
      if (isCancelled(e)) return { deleted, issues, aborted: 'cancelled' }
      throw e
    }
  }
  if (locals.length === 0) return { deleted, issues }

  // Do not pre-walk the whole tree with countWorkUnits — that blocked the UI
  // for minutes on large Shift+Del batches before the first progress tick.
  // Start with selected roots; deleteTree ticks expand the total as files go.
  const progress = beginOp('delete', Math.max(locals.length, 1), 'Deleting…')
  // Keep Chromium/Node directory watches from re-arming SMB handles while a
  // permanent delete is walking a NAS recycle folder.
  suspendWatching()
  muteWatchers(OP_MUTE_MS)
  try {
    for (const p of locals) {
      progress.throwIfCancelled()
      await maybeYieldMain()
      let isDir = false
      try {
        const st = await fsp.lstat(p)
        isDir = st.isDirectory()
        if (!isDir) {
          const ext = path.extname(path.basename(p)).replace(/^\./, '').toLowerCase()
          statsFiles.push({ path: p, size: st.size, ext })
        }
      } catch {
        /* ignore */
      }
      releaseWatchersAffecting([p])
      muteWatchers(8000)
      try {
        await unprojectVirtualFolderIfNeeded(p)
        if (process.platform === 'win32' && isNasRecyclePath(p)) {
          // QNAP's @Recycle is a server-side special folder. Windows Explorer
          // uses the shell delete operation here; raw SMB unlink can be
          // rejected even for the same account.
          progress.pulse(p)
          deletePathWin32Permanent(p)
          progress.tick(p)
        } else {
          await deleteTree(p, progress)
        }
        await verifyPathDeleted(p, isDir)
        deleted.push(p)
      } catch (e) {
        if (isCancelled(e)) throw e
        // SMB servers can briefly report a sharing violation while their
        // recycle-bin metadata catches up. Let Node perform its native retry
        // sequence before surfacing a review item.
        try {
          await fsp.rm(p, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
          await verifyPathDeleted(p, isDir)
          deleted.push(p)
        } catch (retryError) {
          if (isCancelled(retryError)) throw retryError
          issues.push(await toIssue(retryError, 'delete', p, undefined, isDir))
        }
      }
    }
    progress.finish()
  } catch (e) {
    progress.fail()
    if (isCancelled(e)) return { deleted, issues, aborted: 'cancelled' }
    throw e
  } finally {
    muteWatchers(8000)
    resumeWatching()
  }
  const patchedStatsPaths = await patchStatsForSuccessfulRemoves(statsFiles, deleted)
  return { deleted, issues, ...(patchedStatsPaths.length > 0 ? { patchedStatsPaths } : {}) }
}

export async function resolveOpIssues(req: ResolveIssuesRequest): Promise<ResolveIssuesResponse> {
  const out: ResolveIssuesResponse = {
    copied: [],
    moved: [],
    moves: [],
    trashed: [],
    deleted: [],
    skipped: 0,
    issues: []
  }
  const dest = req.destinationDir
  const work = req.items.filter((it) => it.decision !== 'skip')
  out.skipped = req.items.length - work.length

  if (req.op === 'rename') {
    for (const it of work) {
      const d = resolveIssueDecision(it.decision, it)
      if (d === 'skip') {
        out.skipped += 1
        continue
      }
      if (!it.dest) {
        out.issues.push({
          kind: 'io',
          code: 'validation',
          source: it.source,
          message: 'Rename review is missing the destination path'
        })
        continue
      }
      try {
        const res = await renameEntry(
          it.source,
          entryBasename(it.dest),
          d === 'retry' ? 'fail' : d
        )
        out.moved.push(res.path)
        out.moves.push({ from: it.source, to: res.path })
      } catch (e) {
        out.issues.push(await toIssue(e, 'move', it.source, it.dest))
      }
    }
    return out
  }

  if (req.op === 'trash') {
    const paths = work.map((it) => it.source)
    if (paths.length === 0) return out
    const res = await trashEntries(paths)
    out.trashed = res.trashed
    out.issues = res.issues
    if (res.patchedStatsPaths?.length) out.patchedStatsPaths = res.patchedStatsPaths
    return out
  }
  if (req.op === 'delete') {
    const paths = work.map((it) => it.source)
    if (paths.length === 0) return out
    const res = await deletePermanently(paths)
    out.deleted = res.deleted
    out.issues = res.issues
    if (res.patchedStatsPaths?.length) out.patchedStatsPaths = res.patchedStatsPaths
    return out
  }

  if (!dest) {
    throw new AppError('validation', 'Destination folder is required to resolve copy/move issues')
  }

  const replace: string[] = []
  const rename: string[] = []
  const retry: string[] = []
  for (const it of work) {
    const d = resolveIssueDecision(it.decision, it)
    if (d === 'skip') {
      out.skipped += 1
      continue
    }
    if (d === 'rename') rename.push(it.source)
    else if (d === 'replace') replace.push(it.source)
    else retry.push(it.source)
  }

  const run = req.op === 'copy' ? copyEntries : moveEntries
  if (replace.length > 0) {
    const res = await run(replace, dest, 'replace')
    if ('copied' in res && req.op === 'copy') out.copied.push(...res.copied)
    if ('moved' in res && req.op === 'move') {
      out.moved.push(...res.moved)
      out.moves.push(...res.moves)
    }
    out.skipped += res.skipped.length
    out.issues.push(...res.issues)
  }
  if (rename.length > 0) {
    const res = await run(rename, dest, 'rename')
    if ('copied' in res && req.op === 'copy') out.copied.push(...res.copied)
    if ('moved' in res && req.op === 'move') {
      out.moved.push(...res.moved)
      out.moves.push(...res.moves)
    }
    out.skipped += res.skipped.length
    out.issues.push(...res.issues)
  }
  if (retry.length > 0) {
    const res = await run(retry, dest, 'fail')
    if ('copied' in res && req.op === 'copy') out.copied.push(...res.copied)
    if ('moved' in res && req.op === 'move') {
      out.moved.push(...res.moved)
      out.moves.push(...res.moves)
    }
    out.skipped += res.skipped.length
    out.issues.push(...res.issues)
  }
  return out
}

const PLAN_MAX_ROWS = 150
const PLAN_MAX_FILES = 80_000

async function measurePathTree(
  root: string,
  opts?: { omitPackingArchives?: boolean }
): Promise<{ kind: EntryKind | null; sizeBytes: number; fileCount: number }> {
  const omit = opts?.omitPackingArchives === true
  if (omit && isOmittedCopyArchive(root)) {
    return { kind: 'file', sizeBytes: 0, fileCount: 0 }
  }
  let kind: EntryKind | null = null
  let sizeBytes = 0
  let fileCount = 0
  let omitted = 0
  try {
    const st = await fsp.lstat(root)
    kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file'
    if (!st.isDirectory()) {
      return { kind, sizeBytes: st.size, fileCount: 1 }
    }
    const stack = [root]
    const seen = new Set<string>()
    while (stack.length > 0 && fileCount < PLAN_MAX_FILES) {
      const p = stack.pop()!
      const key = p.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      let st2: Stats
      try {
        st2 = await fsp.lstat(p)
      } catch {
        continue
      }
      if (st2.isDirectory()) {
        let ents: Dirent[]
        try {
          ents = await fsp.readdir(p, { withFileTypes: true })
        } catch {
          fileCount++
          continue
        }
        if (ents.length === 0) {
          fileCount++
          continue
        }
        for (const e of ents) {
          const child = path.join(p, e.name)
          if (omit && isOmittedCopyArchive(child)) {
            omitted++
            continue
          }
          if (e.isDirectory()) stack.push(child)
          else {
            fileCount++
            try {
              sizeBytes += (await fsp.stat(child)).size
            } catch {
              /* skip */
            }
          }
        }
      } else {
        fileCount++
        sizeBytes += st2.size
      }
    }
    return { kind, sizeBytes, fileCount: omitted > 0 ? fileCount : Math.max(1, fileCount) }
  } catch {
    return { kind, sizeBytes, fileCount: 0 }
  }
}

/** Preview copy/move/trash/delete — no writes. Used by the Ctrl-plan gate in the renderer. */
export async function planFileOp(req: FileOpPlanRequest): Promise<FileOpPlanResponse> {
  const warnings: string[] = []
  const rows: FileOpPlanRow[] = []
  let totalFiles = 0
  let totalBytes = 0
  let conflicts = 0
  let skips = 0

  if (req.op === 'copy' || req.op === 'move') {
    const dest = requireAbsolute(req.destinationDir)
    const absSources = req.sources.map((s) => requireAbsolute(s))
    if (dest.toLowerCase().startsWith('mfe-remote://')) {
      warnings.push('Remote targets are not fully enumerated in plan mode.')
    }
    const { crossVolumeMove, sameVolumeRenameOnly } = moveVolumeFlags(absSources, dest)
    const ntfsAdsRelevant =
      pathIsNtfs(dest) || absSources.some((s) => pathIsNtfs(s) && !s.toLowerCase().startsWith('mfe-remote://'))
    if (req.op === 'move' && sameVolumeRenameOnly) {
      warnings.push('Same-volume move renames in place — no file data is copied.')
    }
    if (req.op === 'move' && crossVolumeMove) {
      warnings.push(
        'Cross-volume items are copied to the destination, then the source is removed.'
      )
    }
    const policy =
      req.conflictPolicy ?? defaultPlanConflictPolicy(req.op, req.sources, dest)
    const plan = await planTransfer(req.sources, dest, policy)
    for (const item of plan) {
      if (rows.length >= PLAN_MAX_ROWS) break
      if ('skip' in item) {
        skips++
        const m = await measurePathTree(item.skip, {
          omitPackingArchives: req.op === 'copy'
        })
        rows.push({
          status: 'skip',
          source: item.skip,
          kind: m.kind,
          sizeBytes: m.sizeBytes,
          fileCount: m.fileCount
        })
        continue
      }
      if (req.op === 'copy' && isOmittedCopyArchive(item.source)) {
        skips++
        rows.push({
          status: 'skip',
          source: item.source,
          dest: item.target,
          kind: 'file',
          sizeBytes: 0,
          fileCount: 0
        })
        continue
      }
      if ('conflict' in item) {
        conflicts++
        const m = await measurePathTree(item.source, {
          omitPackingArchives: req.op === 'copy'
        })
        rows.push({
          status: 'conflict',
          source: item.source,
          dest: item.target,
          kind: m.kind,
          sizeBytes: m.sizeBytes,
          fileCount: m.fileCount
        })
        totalFiles += m.fileCount
        totalBytes += m.sizeBytes
        continue
      }
      const m = await measurePathTree(item.source, {
        omitPackingArchives: req.op === 'copy'
      })
      rows.push({
        status: 'ok',
        source: item.source,
        dest: item.target,
        kind: m.kind,
        sizeBytes: m.sizeBytes,
        fileCount: m.fileCount
      })
      totalFiles += m.fileCount
      totalBytes += m.sizeBytes
    }
    const truncated = plan.length > rows.length
    if (truncated) warnings.push(`Showing first ${PLAN_MAX_ROWS} of ${plan.length} top-level items.`)
    return {
      op: req.op,
      destinationDir: dest,
      sourceSummary: summarizeSourceDirs(absSources),
      conflictPolicy: policy,
      capabilities: {
        verify: req.op === 'copy',
        preserveTimestamps: req.op === 'copy' || crossVolumeMove,
        preserveAds: ntfsAdsRelevant && (req.op === 'copy' || crossVolumeMove),
        crossVolumeMove,
        sameVolumeRenameOnly,
        ntfsAdsRelevant,
        continueOnRecoverable: true
      },
      rows,
      truncated,
      totals: {
        topLevel: plan.length,
        files: totalFiles,
        bytes: totalBytes,
        conflicts,
        skips
      },
      warnings
    }
  }

  if (req.op !== 'trash' && req.op !== 'delete') {
    throw new AppError('validation', 'Invalid plan operation')
  }

  for (const raw of req.paths) {
    if (rows.length >= PLAN_MAX_ROWS) break
    const p = requireAbsolute(raw)
    if (isVolumeRootPath(p)) {
      skips++
      rows.push({
        status: 'skip',
        source: p,
        kind: 'dir',
        sizeBytes: 0,
        fileCount: 0
      })
      continue
    }
    const m = await measurePathTree(p)
    rows.push({
      status: 'ok',
      source: p,
      kind: m.kind,
      sizeBytes: m.sizeBytes,
      fileCount: m.fileCount
    })
    totalFiles += m.fileCount
    totalBytes += m.sizeBytes
  }
  const truncated = req.paths.length > rows.length
  if (truncated) warnings.push(`Showing first ${PLAN_MAX_ROWS} of ${req.paths.length} items.`)
  if (req.paths.some((p) => p.toLowerCase().startsWith('mfe-remote://'))) {
    warnings.push('Remote deletes may not use the Windows Recycle Bin.')
  }
  warnings.push(...(await enrichDeletePlanWarnings(req.paths)))
  return {
    op: req.op,
    deletePermanent: req.op === 'delete',
    conflictPolicy: 'fail',
    capabilities: {
      verify: false,
      preserveTimestamps: false,
      preserveAds: false,
      crossVolumeMove: false,
      sameVolumeRenameOnly: false,
      ntfsAdsRelevant: false,
      continueOnRecoverable: false
    },
    rows,
    truncated,
    totals: {
      topLevel: req.paths.length,
      files: totalFiles,
      bytes: totalBytes,
      conflicts: 0,
      skips
    },
    warnings
  }
}
