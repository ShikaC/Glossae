import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { app, shell } from 'electron'
import type { InstalledAppInfo } from '@contracts/types'

const execFileAsync = promisify(execFile)

const CACHE_TTL_MS = 300_000
const MIN_FORCE_REFRESH_INTERVAL_MS = 3_000
const MAX_SCANNED_APPS = 800
const MAX_PLIST_BYTES = 1_048_576
const ICON_CONCURRENCY = 16
const MDLS_CHUNK_SIZE = 120
const JXA_CHUNK_SIZE = 48
const JXA_CONCURRENCY = 3

/**
 * macOS /System/Applications 中日常阅读、写作、终端或密码管理高频应用白名单；
 * 其余系统工具（如 AirPort Utility、Audio MIDI Setup、Apps、Disk Utility 等）默认归类为系统工具并折起，
 * 支持用户通过搜索框或“显示系统工具”开关按需展现。
 */
const EVERYDAY_MAC_SYSTEM_BUNDLE_IDS = new Set([
  'com.apple.safari',
  'com.apple.mail',
  'com.apple.mobilesms',
  'com.apple.notes',
  'com.apple.preview',
  'com.apple.textedit',
  'com.apple.ical',
  'com.apple.reminders',
  'com.apple.ibooksx',
  'com.apple.freeform',
  'com.apple.passwords',
  'com.apple.stickies',
  'com.apple.terminal',
  'com.apple.keychainaccess',
  'com.apple.dictionary',
])

const EVERYDAY_MAC_SYSTEM_NAMES = new Set([
  'safari',
  'mail',
  'messages',
  'notes',
  'preview',
  'textedit',
  'calendar',
  'reminders',
  'books',
  'freeform',
  'passwords',
  'stickies',
  'terminal',
  'keychain access',
  'dictionary',
])

const NON_EVERYDAY_HELPER_NAME_RE =
  /(uninstaller|uninstall|updater|update helper|helper|daemon|diagnostics|crash\s*reporter|installer|uninstall\s)/i

/**
 * 通过原生 AppKit NSWorkspace.iconForFile 批量渲染真实 macOS .app 图标与本地化显示名。
 */
const MAC_JXA_ICON_AND_NAME_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const fm = $.NSFileManager.defaultManager;
  const out = {};
  const dim = 36;
  const size = $.NSMakeSize(dim, dim);
  const rect = $.NSMakeRect(0, 0, dim, dim);
  for (const p of argv) {
    try {
      const nsPath = $(p);
      const displayName = ObjC.unwrap(fm.displayNameAtPath(nsPath));
      const img = ws.iconForFile(nsPath);
      let icon = "";
      if (img) {
        const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
          null, dim, dim, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
        );
        rep.setSize(size);
        $.NSGraphicsContext.saveGraphicsState;
        $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
        img.drawInRectFromRectOperationFraction(rect, $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
        $.NSGraphicsContext.restoreGraphicsState;
        const pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
        if (pngData) {
          icon = "data:image/png;base64," + ObjC.unwrap(pngData.base64EncodedStringWithOptions(0));
        }
      }
      out[p] = { displayName, icon };
    } catch (e) {}
  }
  return JSON.stringify(out);
}
`

interface DiscoveredAppEntry {
  appPath: string
  fsName: string
  name: string
  bundleId?: string
  valueOverride?: string
  iconDataUrl?: string
  isSystemUtility: boolean
}

let cachedApps: { createdAt: number; expiresAt: number; items: InstalledAppInfo[] } | null = null
let inFlightScan: Promise<InstalledAppInfo[]> | null = null

export function stripAppExtension(name: string): string {
  return name.replace(/\.app$/i, '').trim()
}

export function isSelfApp(fsName: string, bundleId?: string): boolean {
  const lowerName = fsName.trim().toLowerCase()
  const lowerId = (bundleId ?? '').trim().toLowerCase()
  return lowerName === 'glossae' || lowerName === 'electron' || lowerId === 'com.glossae.app'
}

export function classifyMacSystemUtility(
  appPath: string,
  fsName: string,
  bundleId?: string,
): boolean {
  if (NON_EVERYDAY_HELPER_NAME_RE.test(fsName)) {
    return true
  }
  const normalizedPath = appPath.toLowerCase()
  const isSystemDir =
    normalizedPath.startsWith('/system/applications/') ||
    normalizedPath.startsWith('/applications/utilities/')
  if (!isSystemDir) {
    return false
  }
  const lowerBundle = (bundleId ?? '').trim().toLowerCase()
  const lowerName = fsName.trim().toLowerCase()
  if (lowerBundle && EVERYDAY_MAC_SYSTEM_BUNDLE_IDS.has(lowerBundle)) {
    return false
  }
  if (EVERYDAY_MAC_SYSTEM_NAMES.has(lowerName)) {
    return false
  }
  return true
}

export function isUncPath(targetPath: string | undefined): boolean {
  if (!targetPath) return false
  const trimmed = targetPath.trim()
  const normalized = trimmed.replace(/\//g, '\\').toLowerCase()
  return (
    normalized.startsWith('\\\\') ||
    normalized.startsWith('\\??\\unc\\') ||
    normalized.startsWith('file:') ||
    normalized.startsWith('http:') ||
    normalized.startsWith('https:') ||
    normalized.startsWith('ftp:') ||
    normalized.startsWith('webdav:')
  )
}

/**
 * 轻量读取 XML 格式的 Info.plist：先校验普通文件与体积上限（<= 1MB），
 * 跳过二进制 plist、管道或超大文件，避免挂起或 OOM。
 */
async function readXmlInfoPlistMeta(
  appPath: string,
): Promise<{ bundleId?: string; displayName?: string }> {
  try {
    const plistPath = path.join(appPath, 'Contents', 'Info.plist')
    const stat = await fs.promises.stat(plistPath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PLIST_BYTES) {
      return {}
    }
    const buf = await fs.promises.readFile(plistPath)
    if (buf.subarray(0, 6).toString('ascii') === 'bplist') return {}
    const text = buf.toString('utf8')
    const bundleMatch = text.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)
    const displayMatch =
      text.match(/<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)<\/string>/) ??
      text.match(/<key>CFBundleName<\/key>\s*<string>([^<]+)<\/string>/)
    return {
      ...(bundleMatch?.[1]?.trim() ? { bundleId: bundleMatch[1].trim() } : {}),
      ...(displayMatch?.[1]?.trim() ? { displayName: stripAppExtension(displayMatch[1]) } : {}),
    }
  } catch {
    return {}
  }
}

async function scanMacAppPaths(): Promise<string[]> {
  const roots = [
    { dir: '/Applications', maxDepth: 2 },
    { dir: path.join(os.homedir(), 'Applications'), maxDepth: 2 },
    { dir: '/System/Applications', maxDepth: 2 },
    { dir: '/System/Applications/Utilities', maxDepth: 1 },
  ]
  const seenPaths = new Set<string>()
  const visitedDirs = new Set<string>()
  const results: string[] = []

  async function walk(dir: string, depth: number, maxDepth: number): Promise<void> {
    if (results.length >= MAX_SCANNED_APPS) return
    let realDir: string
    try {
      realDir = await fs.promises.realpath(dir)
    } catch {
      return
    }
    if (visitedDirs.has(realDir)) return
    visitedDirs.add(realDir)

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCANNED_APPS) break
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.name.endsWith('.app')) {
        // 校验 .app 目标真实存在且为目录，自动剔除失效软链接与非目录占位文件
        let stat: fs.Stats
        let resolved: string
        try {
          stat = await fs.promises.stat(fullPath)
          if (!stat.isDirectory()) continue
          resolved = await fs.promises.realpath(fullPath)
        } catch {
          continue
        }
        if (!seenPaths.has(resolved)) {
          seenPaths.add(resolved)
          results.push(resolved)
        }
        continue
      }
      if (depth < maxDepth && entry.isDirectory()) {
        await walk(fullPath, depth + 1, maxDepth)
      }
    }
  }

  for (const root of roots) {
    if (results.length >= MAX_SCANNED_APPS) break
    await walk(root.dir, 1, root.maxDepth)
  }
  return results
}

interface MdlsBatchOptions {
  execMdls?: (chunk: string[]) => Promise<string>
  maxBatchMs?: number
  maxBisectFailures?: number
  now?: () => number
}

interface MdlsBatchBudget {
  tripped: boolean
  bisectFailures: number
  maxBisectFailures: number
  deadlineMs: number
  now: () => number
  execMdls: (chunk: string[]) => Promise<string>
}

const MDLS_BATCH_BUDGET_MS = 6_000
const MDLS_MAX_BISECT_FAILURES = 8

function isSystemMdlsFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { killed?: boolean; signal?: string | null; code?: string | number }
  return Boolean(
    e.killed || e.signal || e.code === 'ETIMEDOUT' || e.code === 'ENOENT' || e.code === 'EACCES',
  )
}

async function defaultExecMdls(chunk: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    '/usr/bin/mdls',
    ['-name', 'kMDItemCFBundleIdentifier', '-name', 'kMDItemDisplayName', '-raw', '--', ...chunk],
    { timeout: 3000, maxBuffer: 8 * 1024 * 1024 },
  )
  return stdout
}

async function queryMdlsChunk(
  chunk: string[],
  metaMap: Map<string, { bundleId?: string; displayName?: string }>,
  budget: MdlsBatchBudget,
): Promise<void> {
  if (chunk.length === 0 || budget.tripped || budget.now() >= budget.deadlineMs) return
  try {
    const stdout = await budget.execMdls(chunk)
    const tokens = stdout.split('\0')
    for (let idx = 0; idx < chunk.length; idx++) {
      const appPath = chunk[idx]!
      const rawBundle = (tokens[idx * 2] ?? '').trim()
      const rawDisplay = (tokens[idx * 2 + 1] ?? '').trim()
      const bundleId = rawBundle && rawBundle !== '(null)' ? rawBundle : undefined
      const displayName =
        rawDisplay && rawDisplay !== '(null)' ? stripAppExtension(rawDisplay) : undefined
      metaMap.set(appPath, {
        ...(bundleId ? { bundleId } : {}),
        ...(displayName ? { displayName } : {}),
      })
    }
  } catch (err) {
    // 超时、被信号终止或二进制不可用属于系统级故障，立即熔断整批并交由本地 Info.plist 兜底
    if (isSystemMdlsFailure(err) || budget.now() >= budget.deadlineMs) {
      budget.tripped = true
      return
    }
    // 仅对单条坏路径导致的非 0 退出做有界二分隔离，封顶失败次数避免子进程风暴
    budget.bisectFailures += 1
    if (budget.bisectFailures > budget.maxBisectFailures) {
      budget.tripped = true
      return
    }
    if (chunk.length > 1) {
      const mid = Math.ceil(chunk.length / 2)
      await queryMdlsChunk(chunk.slice(0, mid), metaMap, budget)
      await queryMdlsChunk(chunk.slice(mid), metaMap, budget)
    }
  }
}

export async function readMacBundleIdsBatch(
  appPaths: string[],
  options?: MdlsBatchOptions,
): Promise<Map<string, { bundleId?: string; displayName?: string }>> {
  const metaMap = new Map<string, { bundleId?: string; displayName?: string }>()
  const now = options?.now ?? (() => Date.now())
  const budget: MdlsBatchBudget = {
    tripped: false,
    bisectFailures: 0,
    maxBisectFailures: options?.maxBisectFailures ?? MDLS_MAX_BISECT_FAILURES,
    deadlineMs: now() + (options?.maxBatchMs ?? MDLS_BATCH_BUDGET_MS),
    now,
    execMdls: options?.execMdls ?? defaultExecMdls,
  }
  for (let i = 0; i < appPaths.length; i += MDLS_CHUNK_SIZE) {
    if (budget.tripped || now() >= budget.deadlineMs) break
    await queryMdlsChunk(appPaths.slice(i, i + MDLS_CHUNK_SIZE), metaMap, budget)
  }
  return metaMap
}

async function readMacIconsAndNamesBatch(
  appPaths: string[],
): Promise<Map<string, { displayName?: string; icon?: string }>> {
  const result = new Map<string, { displayName?: string; icon?: string }>()
  const chunks: string[][] = []
  for (let i = 0; i < appPaths.length; i += JXA_CHUNK_SIZE) {
    chunks.push(appPaths.slice(i, i + JXA_CHUNK_SIZE))
  }

  let cursor = 0
  async function worker(): Promise<void> {
    while (cursor < chunks.length) {
      const chunk = chunks[cursor++]!
      try {
        const { stdout } = await execFileAsync(
          '/usr/bin/osascript',
          ['-l', 'JavaScript', '-e', MAC_JXA_ICON_AND_NAME_SCRIPT, '--', ...chunk],
          { timeout: 12_000, maxBuffer: 32 * 1024 * 1024 },
        )
        const parsed = JSON.parse(stdout) as Record<string, { displayName?: string; icon?: string }>
        for (const [p, entry] of Object.entries(parsed)) {
          result.set(p, {
            ...(entry.displayName?.trim()
              ? { displayName: stripAppExtension(entry.displayName) }
              : {}),
            ...(entry.icon?.startsWith('data:image/') ? { icon: entry.icon } : {}),
          })
        }
      } catch {
        // 单批失败时优雅降级为文字首字母占位
      }
    }
  }

  const workers = Array.from({ length: Math.min(JXA_CONCURRENCY, chunks.length) }, () => worker())
  await Promise.all(workers)
  return result
}

async function discoverMacApps(): Promise<DiscoveredAppEntry[]> {
  const appPaths = await scanMacAppPaths()
  if (appPaths.length === 0) return []

  const [mdlsMeta, jxaMeta] = await Promise.all([
    readMacBundleIdsBatch(appPaths),
    readMacIconsAndNamesBatch(appPaths),
  ])

  const deduped = new Map<string, DiscoveredAppEntry>()
  for (const appPath of appPaths) {
    const fsName = stripAppExtension(path.basename(appPath))
    if (!fsName) continue
    const fromMdls = mdlsMeta.get(appPath) ?? {}
    const fromJxa = jxaMeta.get(appPath) ?? {}
    let bundleId = fromMdls.bundleId
    let displayName = fromJxa.displayName ?? fromMdls.displayName

    if (!bundleId || !displayName) {
      const fromPlist = await readXmlInfoPlistMeta(appPath)
      bundleId = bundleId ?? fromPlist.bundleId
      displayName = displayName ?? fromPlist.displayName
    }

    if (isSelfApp(fsName, bundleId)) continue

    const name = displayName || fsName
    const dedupeKey = (bundleId || fsName).toLowerCase()
    const isSystemUtility = classifyMacSystemUtility(appPath, fsName, bundleId)
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, {
        appPath,
        fsName,
        name,
        ...(bundleId ? { bundleId } : {}),
        ...(fromJxa.icon ? { iconDataUrl: fromJxa.icon } : {}),
        isSystemUtility,
      })
    }
  }

  return Array.from(deduped.values())
}

async function discoverWindowsApps(): Promise<DiscoveredAppEntry[]> {
  const roots = [
    process.env.ProgramData
      ? path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
      : null,
    process.env.APPDATA
      ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
      : null,
  ].filter((p): p is string => Boolean(p))

  const deduped = new Map<string, DiscoveredAppEntry>()
  const skipPattern = /(uninstall|卸载|readme|help|license|manual|website)/i

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 3 || deduped.size >= MAX_SCANNED_APPS) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (deduped.size >= MAX_SCANNED_APPS) break
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
        continue
      }
      if (!entry.name.toLowerCase().endsWith('.lnk')) continue
      const stem = entry.name.replace(/\.lnk$/i, '').trim()
      if (!stem || skipPattern.test(stem) || isSelfApp(stem)) continue

      // 解析快捷方式目标，跳过指向 UNC 网络路径的 .lnk，并提取真实可执行文件名供排除列表匹配
      let iconSourcePath = fullPath
      let valueOverride: string | undefined
      try {
        const link = shell.readShortcutLink(fullPath)
        if (isUncPath(link.target) || isUncPath(link.icon)) {
          continue
        }
        if (link.target?.trim()) {
          const targetBase = path.basename(link.target.trim())
          const exeStem = targetBase.replace(/\.exe$/i, '').trim()
          if (exeStem && !isSelfApp(exeStem)) {
            valueOverride = exeStem
          }
          if (targetBase.toLowerCase().endsWith('.exe')) {
            iconSourcePath = link.target.trim()
          }
        }
      } catch {
        // 无法解析快捷方式时跳过该项，避免触发潜在远程路径解析
        continue
      }

      const key = (valueOverride || stem).toLowerCase()
      const lowerPath = fullPath.toLowerCase()
      const isSystemUtility =
        lowerPath.includes('\\windows accessories\\') ||
        lowerPath.includes('\\windows administrative tools\\') ||
        lowerPath.includes('\\windows system\\') ||
        lowerPath.includes('\\accessibility\\')
      if (!deduped.has(key)) {
        deduped.set(key, {
          appPath: iconSourcePath,
          fsName: valueOverride || stem,
          name: stem,
          ...(valueOverride ? { valueOverride } : {}),
          isSystemUtility,
        })
      }
    }
  }

  for (const root of roots) {
    if (deduped.size >= MAX_SCANNED_APPS) break
    await walk(root, 1)
  }

  const list = Array.from(deduped.values())
  for (let i = 0; i < list.length; i += ICON_CONCURRENCY) {
    const batch = list.slice(i, i + ICON_CONCURRENCY)
    const icons = await Promise.all(
      batch.map(async (entry) => {
        try {
          const icon = await app.getFileIcon(entry.appPath, { size: 'normal' })
          if (icon.isEmpty()) return undefined
          const resized = icon.resize({ width: 32, height: 32, quality: 'good' })
          const dataUrl = resized.toDataURL()
          return dataUrl.startsWith('data:image/') ? dataUrl : undefined
        } catch {
          return undefined
        }
      }),
    )
    for (let j = 0; j < batch.length; j++) {
      const iconDataUrl = icons[j]
      if (iconDataUrl) {
        batch[j]!.iconDataUrl = iconDataUrl
      }
    }
  }
  return list
}

async function scanInstalledAppsFresh(): Promise<InstalledAppInfo[]> {
  const discovered =
    process.platform === 'darwin'
      ? await discoverMacApps()
      : process.platform === 'win32'
        ? await discoverWindowsApps()
        : []

  discovered.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const items: InstalledAppInfo[] = discovered.map((entry) => ({
    name: entry.name,
    fsName: entry.fsName,
    ...(entry.bundleId ? { bundleId: entry.bundleId } : {}),
    value: entry.bundleId || entry.valueOverride || entry.fsName,
    ...(entry.iconDataUrl ? { iconDataUrl: entry.iconDataUrl } : {}),
    ...(entry.isSystemUtility ? { isSystemUtility: true } : {}),
  }))

  const now = Date.now()
  cachedApps = {
    createdAt: now,
    expiresAt: now + CACHE_TTL_MS,
    items,
  }
  return items
}

/**
 * 自动识别当前电脑已安装的应用及其原生图标（按名称排序，区分日常应用与系统工具，带缓存、冷却与并发合并）。
 */
export async function listInstalledApps(options?: {
  forceRefresh?: boolean
}): Promise<InstalledAppInfo[]> {
  const now = Date.now()
  if (cachedApps) {
    if (!options?.forceRefresh && cachedApps.expiresAt > now) {
      return cachedApps.items
    }
    if (options?.forceRefresh && now - cachedApps.createdAt < MIN_FORCE_REFRESH_INTERVAL_MS) {
      return cachedApps.items
    }
  }
  if (inFlightScan) {
    return inFlightScan
  }
  inFlightScan = scanInstalledAppsFresh().finally(() => {
    inFlightScan = null
  })
  return inFlightScan
}
