import { randomUUID } from 'node:crypto'
import { createAppError, GlossaeError, type AppError } from '@contracts/errors'
import type {
  CaptureCompletion,
  CaptureSelection,
  CaptureSession,
  ContextSnapshot,
  Rect,
  SettingsSection,
} from '@contracts/types'
import type { CapturePort, OcrPort, PermissionPort, WindowPort } from '@core/ports/index'
import type { StructuredLogger } from './logger'
import type { SettingsService } from './settings'

/**
 * 主进程截图与本地 OCR 会话协调服务（M2 单一权威）：
 * - 冻结来源窗口句柄与标题，管理多屏截图会话、承载层 owner、imageRevision / ocrRevision 并发版本控制
 * - 实现视觉通道（vision: true）与文字通道（vision: false，OCR 可编辑确认后发送）双路分流
 * - 图片与 OCR 副本仅保存在内存中，直到结果面板关闭、覆盖层取消关闭或应用退出时释放（AC-04/05/31/32/41/49/62/67/71）
 */

export interface CaptureExplainLaunchPayload {
  captureSessionId: string
  context: ContextSnapshot
  /** 视觉模型上传与结果面板预览用 data URL（已做内存压缩） */
  imageDataUrl: string
  /** 100% 原始无损 PNG data URL（供结果面板“复制图片”与“保存图片”使用） */
  originalImageDataUrl: string
  ocrText: string | null
  includeImage: boolean
  /** 用户基于图片主动输入的首轮提问（可选） */
  instruction?: string
  /** M3：显式开启/关闭本次联网搜索增强 */
  enableWebSearch?: boolean
  sourceWindowHandle?: unknown
  anchorBounds?: Rect
}

export interface CaptureWindowBridge {
  /** 为全部显示器打开覆盖层，返回当前承载工具栏的 owner senderId */
  openOverlays: (session: CaptureSession, activeDisplayId: number) => number | null
  /** 切换承载工具栏的目标显示器，返回新的 owner senderId */
  activateDisplay: (sessionId: string, displayId: number) => number | null
  /** 截图抓取前临时隐藏全部覆盖层，抓取完成后恢复 */
  setOverlaysVisible: (visible: boolean) => Promise<void>
  /** 仅向当前抓取 owner 发送 capture:completed */
  sendCompletedToOwner: (ownerSenderId: number, payload: CaptureCompletion) => void
  /** 仅向当前抓取 owner 发送 capture:ocrResult */
  sendOcrResultToOwner: (
    ownerSenderId: number,
    payload: {
      sessionId: string
      imageRevision: number
      ocrRevision: number
      text?: string
      error?: AppError
    },
  ) => void
  /** 关闭全部截图覆盖层窗口 */
  closeOverlays: () => void
  /** 读取当前鼠标所在显示器 ID */
  getCursorDisplayId: () => number | null
}

export interface CaptureServiceOptions {
  settingsService: Pick<SettingsService, 'getSettingsView' | 'getActiveProfile'>
  permissionPort: PermissionPort
  windowPort: WindowPort
  capturePort: CapturePort
  ocrPort: OcrPort
  windowBridge: CaptureWindowBridge
  openSettingsWindow: (section: SettingsSection) => void
  writeImageDataUrl: (dataUrl: string) => void
  writeClipboardText: (text: string) => void
  /** 可选：将高分辨率 PNG 压缩为适合视觉模型上传的 data URL（不影响剪贴板与 OCR 原图） */
  prepareVisionImage?: (pngDataUrl: string) => string
  onExplainLaunch: (payload: CaptureExplainLaunchPayload) => void
  logger?: StructuredLogger
  /** 隐藏覆盖层后等待窗口合成器刷新的毫秒数（单测可设为 0） */
  captureSettleMs?: number
}

interface ActiveCaptureRecord {
  session: CaptureSession
  sourceWindowHandle?: unknown
  ownerSenderId: number | null
  latestPngDataUrl: string | null
  latestSelection: CaptureSelection | null
  ocrText: string | null
  contextDraft: ContextSnapshot
  captureLocked: boolean
  inFlightCapture: boolean
  inFlightOcrKey: string | null
  inFlightOcrPromise?: Promise<string> | null
  enteredResultPanel: boolean
  explainLaunched?: boolean
  released?: boolean
}

export class CaptureService {
  private readonly settingsService: Pick<SettingsService, 'getSettingsView' | 'getActiveProfile'>
  private readonly permissionPort: PermissionPort
  private readonly windowPort: WindowPort
  private readonly capturePort: CapturePort
  private readonly ocrPort: OcrPort
  private readonly windowBridge: CaptureWindowBridge
  private readonly openSettingsWindow: (section: SettingsSection) => void
  private readonly writeImageDataUrl: (dataUrl: string) => void
  private readonly writeClipboardText: (text: string) => void
  private readonly prepareVisionImage: (pngDataUrl: string) => string
  private readonly onExplainLaunch: (payload: CaptureExplainLaunchPayload) => void
  private readonly logger?: StructuredLogger
  private readonly captureSettleMs: number
  private active: ActiveCaptureRecord | null = null
  /** 已进入结果面板会话的降级 OCR 内存快照（按 sessionId 隔离，面板关闭调用 releaseSession 时立即释放） */
  private readonly panelFallbackSnapshots = new Map<
    string,
    { pngDataUrl: string; ocrText: string | null }
  >()
  /** 记录已被显式取消或释放的会话 ID，防止视觉通道 1500ms 辅助 OCR 竞态结束后复活已释放会话 */
  private readonly releasedSessionIds = new Set<string>()
  private startSeq = 0

  constructor(options: CaptureServiceOptions) {
    this.settingsService = options.settingsService
    this.permissionPort = options.permissionPort
    this.windowPort = options.windowPort
    this.capturePort = options.capturePort
    this.ocrPort = options.ocrPort
    this.windowBridge = options.windowBridge
    this.openSettingsWindow = options.openSettingsWindow
    this.writeImageDataUrl = options.writeImageDataUrl
    this.writeClipboardText = options.writeClipboardText
    this.prepareVisionImage = options.prepareVisionImage ?? ((url) => url)
    this.onExplainLaunch = options.onExplainLaunch
    this.logger = options.logger
    this.captureSettleMs = options.captureSettleMs ?? 45
  }

  getActiveSession(): CaptureSession | null {
    return this.active ? { ...this.active.session } : null
  }

  hasActiveSession(sessionId: string): boolean {
    return (
      this.active?.session.sessionId === sessionId || this.panelFallbackSnapshots.has(sessionId)
    )
  }

  /**
   * 触发新一次全屏/多屏截图会话（全局快捷键或托盘入口）。
   */
  async startCapture(): Promise<CaptureSession> {
    const perm = this.permissionPort.getStatus()
    if (perm.screen === 'denied') {
      this.openSettingsWindow('general')
      throw new GlossaeError('E_PERMISSION_SCREEN', '需要屏幕录制权限才能截图，请在系统设置中授权')
    }

    const seq = ++this.startSeq

    // 开启新截图会话前先关闭旧覆盖层并清理旧会话；
    // 若旧会话已进入视觉 1500ms 辅助 OCR 竞态窗口但尚未真正发射结果面板，同步标为 released 阻断其延迟复活抢占新会话
    if (this.active) {
      if (!this.active.enteredResultPanel) {
        this.windowBridge.closeOverlays()
        this.active.released = true
        this.markSessionReleased(this.active.session.sessionId)
        this.active = null
      } else if (!this.active.explainLaunched) {
        this.active.released = true
        this.markSessionReleased(this.active.session.sessionId)
      }
    }

    const activeWindow = await this.windowPort.getActiveWindow().catch(() => null)
    // 若在异步查询前台窗口期间又触发了更新的截图或取消操作，放弃本次过期启动
    if (seq !== this.startSeq) {
      if (this.active) {
        return { ...this.active.session }
      }
      throw new GlossaeError('E_CAPTURE_FAILED', '截图会话已被取消', { retryable: true })
    }
    const displays = this.capturePort.getDisplays()
    if (displays.length === 0) {
      throw new GlossaeError('E_CAPTURE_FAILED', '未检测到可用显示器', { retryable: true })
    }

    const cursorDisplayId = this.windowBridge.getCursorDisplayId()
    const activeDisplay =
      displays.find((d) => d.displayId === cursorDisplayId) ??
      displays.find((d) => d.isPrimary) ??
      displays[0]!

    const settings = this.settingsService.getSettingsView()
    const now = new Date().toISOString()
    const sessionId = randomUUID()
    const session: CaptureSession = {
      sessionId,
      displays,
      mode: 'region',
      sourceApp: activeWindow?.appName ?? null,
      sourceAppId: activeWindow?.appId ?? null,
      sourceTitle: activeWindow?.windowTitle ?? null,
      imageRevision: 0,
      ocrRevision: 0,
      createdAt: now,
    }

    const contextDraft: ContextSnapshot = {
      id: randomUUID(),
      selection: '',
      mode: 'capture',
      origin: 'capture',
      ...(session.sourceApp ? { sourceApp: session.sourceApp } : {}),
      ...(session.sourceAppId ? { sourceAppId: session.sourceAppId } : {}),
      ...(session.sourceTitle ? { windowTitle: session.sourceTitle } : {}),
      captureSessionId: sessionId,
      budgetTokens: settings.context.budgetTokens,
      layers: {
        l1: settings.context.enableWindowTitle,
        l2: false,
        l3: false,
        l4: false,
      },
      capturedAt: now,
    }

    const ownerSenderId = this.windowBridge.openOverlays(session, activeDisplay.displayId)

    this.active = {
      session,
      sourceWindowHandle: activeWindow?.handle,
      ownerSenderId,
      latestPngDataUrl: null,
      latestSelection: null,
      ocrText: null,
      contextDraft,
      captureLocked: false,
      inFlightCapture: false,
      inFlightOcrKey: null,
      enteredResultPanel: false,
    }

    this.logger?.info('capture', {
      message: `started capture session displays=${displays.length} activeDisplay=${activeDisplay.displayId}`,
    })
    return { ...session }
  }

  /**
   * 仅在未进入拖拽/抓取锁定状态时跟随光标切换承载工具栏的覆盖层（AC-71）。
   */
  handleCursorDisplayChanged(displayId: number): void {
    const rec = this.active
    if (!rec || rec.enteredResultPanel || rec.captureLocked || rec.inFlightCapture) return
    const nextOwner = this.windowBridge.activateDisplay(rec.session.sessionId, displayId)
    if (nextOwner !== null) {
      rec.ownerSenderId = nextOwner
    }
  }

  /**
   * 承载层、抓取 owner 意外销毁或任一覆盖层崩溃触发全局关闭时取消本次抓取并释放会话（AC-71）。
   */
  handleOverlayDestroyed(senderId: number, forceReleaseAll = false): void {
    const rec = this.active
    if (!rec || rec.enteredResultPanel) return
    if (forceReleaseAll || rec.ownerSenderId === senderId) {
      rec.released = true
      this.windowBridge.closeOverlays()
      this.active = null
      this.logger?.info('capture', { message: 'capture overlay destroyed, session released' })
    }
  }

  /**
   * 完成框选/整屏提交：临时隐藏覆盖层、抓取合成 PNG、递增 imageRevision/ocrRevision 并清旧 OCR（AC-31 / AC-62 / AC-71）。
   */
  async completeCapture(selection: CaptureSelection, senderId: number): Promise<void> {
    const rec = this.requireActiveRecord(selection.sessionId)
    if (rec.enteredResultPanel) {
      throw new GlossaeError('E_CAPTURE_FAILED', '截图会话已进入解释阶段，无法重新框选', {
        retryable: false,
      })
    }
    // 拦截并发重入，防止上一轮提前恢复覆盖层可见性导致遮罩与工具栏被截入画面
    if (rec.inFlightCapture) {
      return
    }

    rec.captureLocked = true
    rec.ownerSenderId = senderId
    rec.inFlightCapture = true

    const nextImageRev = rec.session.imageRevision + 1
    rec.session.imageRevision = nextImageRev

    try {
      await this.windowBridge.setOverlaysVisible(false)
      if (this.captureSettleMs > 0) {
        await sleep(this.captureSettleMs)
      }

      const pngDataUrl = await this.capturePort.captureAndCompose(
        rec.session,
        selection.displayRects,
      )

      // 若抓取期间会话被取消、已进入结果面板、owner 销毁或已有更新的 imageRevision，直接丢弃旧结果
      if (
        this.active !== rec ||
        rec.enteredResultPanel ||
        rec.released ||
        rec.session.imageRevision !== nextImageRev
      ) {
        return
      }

      rec.session.mode = selection.mode
      rec.session.ocrRevision += 1
      rec.latestPngDataUrl = pngDataUrl
      rec.latestSelection = selection
      rec.ocrText = null
      rec.contextDraft = {
        ...rec.contextDraft,
        id: randomUUID(),
        selection: '',
        capturedAt: new Date().toISOString(),
      }
      rec.inFlightCapture = false

      await this.windowBridge.setOverlaysVisible(true)
      // 恢复覆盖层可见后再次确认会话与版本仍有效，避免间隙取消或已进入结果面板后误推完成事件
      if (
        this.active !== rec ||
        rec.enteredResultPanel ||
        rec.released ||
        rec.session.imageRevision !== nextImageRev
      ) {
        return
      }
      if (rec.ownerSenderId !== null) {
        this.windowBridge.sendCompletedToOwner(rec.ownerSenderId, {
          selection,
          imageRevision: nextImageRev,
          ocrRevision: rec.session.ocrRevision,
        })
      }
    } catch (err) {
      if (
        this.active === rec &&
        !rec.enteredResultPanel &&
        !rec.released &&
        rec.session.imageRevision === nextImageRev
      ) {
        rec.inFlightCapture = false
        rec.captureLocked = false
        await this.windowBridge.setOverlaysVisible(true)
      }
      if (err instanceof GlossaeError) throw err
      throw new GlossaeError('E_CAPTURE_FAILED', '屏幕抓取或合成失败，请重新框选', {
        retryable: true,
      })
    }
  }

  /**
   * 对当前最新截图执行本地 OCR，或复用同版本缓存，并通过 capture:ocrResult 回传 owner（AC-49 / AC-62 / AC-71）。
   */
  async runOcr(sessionId: string, senderId?: number): Promise<void> {
    const rec = this.requireActiveRecord(sessionId)
    if (!rec.latestPngDataUrl) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '请先完成截图框选后再执行文字识别', {
        retryable: true,
      })
    }

    const ownerId = rec.ownerSenderId ?? senderId
    const expectedImageRev = rec.session.imageRevision
    const expectedOcrRev = rec.session.ocrRevision
    const ocrKey = `${expectedImageRev}:${expectedOcrRev}`

    // 同一版本已有非空 OCR 副本时直接复用，不重复跑模型
    if (rec.ocrText !== null && rec.ocrText.trim().length > 0) {
      if (ownerId !== undefined && ownerId !== null) {
        this.windowBridge.sendOcrResultToOwner(ownerId, {
          sessionId,
          imageRevision: expectedImageRev,
          ocrRevision: expectedOcrRev,
          text: rec.ocrText,
        })
      }
      return
    }
    // 拦截同版本连续点击触发的重复 OCR 排队
    if (rec.inFlightOcrKey === ocrKey) {
      return
    }
    rec.inFlightOcrKey = ocrKey

    const languages = this.settingsService.getSettingsView().context.ocrLanguages
    const ocrPromise = this.ocrPort.recognize(rec.latestPngDataUrl, languages)
    rec.inFlightOcrPromise = ocrPromise
    try {
      const recognized = (await ocrPromise).trim()

      // 版本并发保护：OCR 返回时若图片/OCR 版本已变、会话已释放或已进入结果面板，静默丢弃迟到结果（AC-62）
      if (
        this.active !== rec ||
        rec.enteredResultPanel ||
        rec.released ||
        rec.session.imageRevision !== expectedImageRev ||
        rec.session.ocrRevision !== expectedOcrRev
      ) {
        return
      }

      if (!recognized) {
        if (ownerId !== undefined && ownerId !== null) {
          this.windowBridge.sendOcrResultToOwner(ownerId, {
            sessionId,
            imageRevision: expectedImageRev,
            ocrRevision: expectedOcrRev,
            error: createAppError('E_OCR_FAILED', '未能在截图中识别出文字，可重试或重新框选', {
              retryable: true,
            }),
          })
        }
        return
      }

      rec.ocrText = recognized
      rec.contextDraft = {
        ...rec.contextDraft,
        id: randomUUID(),
        selection: recognized,
      }

      if (ownerId !== undefined && ownerId !== null) {
        this.windowBridge.sendOcrResultToOwner(ownerId, {
          sessionId,
          imageRevision: expectedImageRev,
          ocrRevision: expectedOcrRev,
          text: recognized,
        })
      }
    } catch (err) {
      if (
        this.active !== rec ||
        rec.enteredResultPanel ||
        rec.released ||
        rec.session.imageRevision !== expectedImageRev ||
        rec.session.ocrRevision !== expectedOcrRev
      ) {
        return
      }
      const appError =
        err instanceof GlossaeError
          ? err.appError
          : createAppError('E_OCR_FAILED', '本地文字识别失败，请重试', { retryable: true })
      if (ownerId !== undefined && ownerId !== null) {
        this.windowBridge.sendOcrResultToOwner(ownerId, {
          sessionId,
          imageRevision: expectedImageRev,
          ocrRevision: expectedOcrRev,
          error: appError,
        })
      }
    } finally {
      if (rec.inFlightOcrKey === ocrKey) {
        rec.inFlightOcrKey = null
        rec.inFlightOcrPromise = null
      }
    }
  }

  /**
   * 发起“解释图片”双通道分发（AC-04 / AC-05 / AC-32 / AC-41 / AC-62 / AC-67）：
   * - 非视觉模型（vision: false）：未携带用户确认 ocrText 时先跑 OCR 留在覆盖层确认；携带确认文本后覆盖会话副本并走文字通道
   * - 视觉模型（vision: true）：直接关闭覆盖层并启动视觉请求，同时尝试本地 OCR 作为可选证据源（失败不阻断）
   */
  async explainCapture(
    params: {
      sessionId: string
      ocrText?: string
      instruction?: string
      enableWebSearch?: boolean
    },
    senderId: number,
  ): Promise<void> {
    const rec = this.requireActiveRecord(params.sessionId)
    if (rec.enteredResultPanel) {
      return
    }
    if (rec.inFlightCapture) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图画面仍在抓取中，请稍候片刻', {
        retryable: true,
      })
    }
    if (!rec.latestPngDataUrl) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '当前没有可用的截图图像，请先框选区域', {
        retryable: true,
      })
    }

    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型')
    }

    const settings = this.settingsService.getSettingsView()
    const normalizedInstruction = params.instruction?.trim() || undefined

    // 1. 文字通道（vision: false）：必须经过用户确认 OCR 文本（AC-04 / AC-32）
    if (!activeProfile.vision) {
      if (params.ocrText === undefined) {
        await this.runOcr(params.sessionId, senderId)
        return
      }
      const confirmed = params.ocrText.trim()
      if (!confirmed) {
        throw new GlossaeError('E_OCR_FAILED', '确认发送的识别文本不能为空', { retryable: true })
      }
      rec.ocrText = confirmed
      rec.session.ocrRevision += 1
      const frozenContext: ContextSnapshot = {
        ...rec.contextDraft,
        id: randomUUID(),
        selection: confirmed,
        budgetTokens: settings.context.budgetTokens,
        capturedAt: new Date().toISOString(),
      }
      rec.contextDraft = frozenContext
      rec.enteredResultPanel = true
      rec.explainLaunched = true
      this.windowBridge.closeOverlays()

      try {
        this.onExplainLaunch({
          captureSessionId: rec.session.sessionId,
          context: frozenContext,
          imageDataUrl: this.prepareVisionImage(rec.latestPngDataUrl),
          originalImageDataUrl: rec.latestPngDataUrl,
          ocrText: confirmed,
          includeImage: false,
          ...(normalizedInstruction ? { instruction: normalizedInstruction } : {}),
          ...(params.enableWebSearch !== undefined
            ? { enableWebSearch: params.enableWebSearch }
            : {}),
          sourceWindowHandle: rec.sourceWindowHandle,
        })
      } catch (err) {
        if (this.active === rec) {
          this.active = null
        }
        throw err
      }
      return
    }

    // 2. 视觉通道（vision: true）：先关闭覆盖层并限制可选辅助 OCR 最长等待 1500ms，
    // 防止 OCR 慢推理阻塞结果面板弹出长达 25s，且在等待期间不被后续新截图静默吞掉已提交请求（AC-41）
    rec.enteredResultPanel = true
    this.windowBridge.closeOverlays()
    const capturedPng = rec.latestPngDataUrl

    const currentOcrKey = `${rec.session.imageRevision}:${rec.session.ocrRevision}`
    let resolvedOcr: string | null = null
    let backgroundOcrTask: Promise<string> | null = null
    if (params.ocrText !== undefined && params.ocrText.trim().length > 0) {
      resolvedOcr = params.ocrText.trim()
      rec.ocrText = resolvedOcr
      rec.session.ocrRevision += 1
    } else if (rec.ocrText && rec.ocrText.trim().length > 0) {
      resolvedOcr = rec.ocrText.trim()
    } else {
      let ocrTimer: ReturnType<typeof setTimeout> | null = null
      try {
        // 若用户刚触发的手动 OCR 仍在途且针对同一图像版本，直接复用避免向串行队列重复入队
        const ocrTask =
          rec.inFlightOcrKey === currentOcrKey && rec.inFlightOcrPromise
            ? rec.inFlightOcrPromise
            : this.ocrPort.recognize(capturedPng, settings.context.ocrLanguages)
        backgroundOcrTask = ocrTask
        void ocrTask.catch(() => undefined)
        const autoOcr = await Promise.race([
          ocrTask.then((t) => t.trim()),
          new Promise<null>((resolve) => {
            ocrTimer = setTimeout(() => resolve(null), 1500)
          }),
        ])
        if (autoOcr) {
          resolvedOcr = autoOcr
          rec.ocrText = autoOcr
        }
      } catch {
        // AC-41：视觉通道辅助 OCR 失败不阻断图片请求
        resolvedOcr = null
      } finally {
        if (ocrTimer) clearTimeout(ocrTimer)
      }
    }

    // 若在 1500ms 辅助 OCR 竞态窗口内当前会话已被显式取消或释放，立即中止，防止复活已释放快照与启动多余请求
    if (rec.released || this.releasedSessionIds.has(rec.session.sessionId)) {
      this.releasedSessionIds.delete(rec.session.sessionId)
      return
    }

    const frozenContext: ContextSnapshot = {
      ...rec.contextDraft,
      id: randomUUID(),
      selection: resolvedOcr ?? '',
      budgetTokens: settings.context.budgetTokens,
      capturedAt: new Date().toISOString(),
    }
    rec.contextDraft = frozenContext

    // 保存进入结果面板后的独立降级快照，避免用户在解释期间开启新截图覆盖 single active 导致旧会话视觉降级失败
    this.panelFallbackSnapshots.set(rec.session.sessionId, {
      pngDataUrl: capturedPng,
      ocrText: resolvedOcr,
    })

    // 若辅助 OCR 超过 1500ms 仍在后台运行，完成后静默回填至降级快照，避免视觉 400 降级重复执行 OCR
    if (!resolvedOcr && backgroundOcrTask) {
      const targetSessionId = rec.session.sessionId
      void backgroundOcrTask
        .then((lateText) => {
          const trimmed = lateText.trim()
          if (!trimmed) return
          const snap = this.panelFallbackSnapshots.get(targetSessionId)
          if (snap && !snap.ocrText) {
            snap.ocrText = trimmed
          }
        })
        .catch(() => undefined)
    }

    try {
      rec.explainLaunched = true
      this.onExplainLaunch({
        captureSessionId: rec.session.sessionId,
        context: frozenContext,
        imageDataUrl: this.prepareVisionImage(capturedPng),
        originalImageDataUrl: capturedPng,
        ocrText: resolvedOcr,
        includeImage: true,
        ...(normalizedInstruction ? { instruction: normalizedInstruction } : {}),
        ...(params.enableWebSearch !== undefined
          ? { enableWebSearch: params.enableWebSearch }
          : {}),
        sourceWindowHandle: rec.sourceWindowHandle,
      })
    } catch (err) {
      this.panelFallbackSnapshots.delete(rec.session.sessionId)
      if (this.active === rec) {
        this.active = null
      }
      throw err
    }
  }

  /**
   * 供 RequestPipelineService 在视觉 400/415 自动降级时按“会话副本 -> 即时 OCR”顺序获取降级文本（AC-05）。
   */
  async resolveOcrForVisionFallback(sessionId: string): Promise<string | null> {
    const panelSnap = this.panelFallbackSnapshots.get(sessionId)
    const activeRec = this.active?.session.sessionId === sessionId ? this.active : null
    const existingOcr = activeRec?.ocrText?.trim() || panelSnap?.ocrText?.trim() || ''
    if (existingOcr) {
      return existingOcr
    }
    const pngDataUrl = activeRec?.latestPngDataUrl ?? panelSnap?.pngDataUrl ?? null
    if (!pngDataUrl) return null
    try {
      const languages = this.settingsService.getSettingsView().context.ocrLanguages
      const text = (await this.ocrPort.recognize(pngDataUrl, languages)).trim()
      if (text) {
        if (activeRec) activeRec.ocrText = text
        if (panelSnap) panelSnap.ocrText = text
        return text
      }
    } catch {
      // OCR 不可用时返回 null，交由调用方按 AC-05 返回 E_PROVIDER_BAD_REQUEST
    }
    return null
  }

  copyImage(sessionId: string): void {
    const rec = this.requireActiveRecord(sessionId)
    if (!rec.latestPngDataUrl) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '当前没有可复制的截图图像', { retryable: true })
    }
    this.writeImageDataUrl(rec.latestPngDataUrl)
    this.windowBridge.closeOverlays()
    this.active = null
  }

  copyText(sessionId: string, text: string): void {
    this.requireActiveRecord(sessionId)
    this.writeClipboardText(text)
    this.windowBridge.closeOverlays()
    this.active = null
  }

  /**
   * 外部发起新划词动作或页面解释时，作废尚未真正发射结果面板的在途视觉辅助 OCR 竞态会话，防止延迟复活抢占新会话。
   */
  cancelPendingExplainLaunch(): void {
    if (this.active && this.active.enteredResultPanel && !this.active.explainLaunched) {
      this.active.released = true
      this.markSessionReleased(this.active.session.sessionId)
      this.active = null
    }
  }

  cancelCapture(sessionId: string): void {
    if (sessionId === '__orphan__') {
      if (this.active && !this.active.enteredResultPanel) {
        this.markSessionReleased(this.active.session.sessionId)
        this.active.released = true
        this.active = null
      }
      this.windowBridge.closeOverlays()
      this.logger?.info('capture', { message: 'orphan capture overlay cancelled via fallback Esc' })
      return
    }
    this.markSessionReleased(sessionId)
    if (this.active && this.active.session.sessionId === sessionId) {
      this.active.released = true
      this.windowBridge.closeOverlays()
      this.active = null
      this.logger?.info('capture', { message: 'capture session cancelled' })
      return
    }
    // 仅当无活跃新会话时才兜底关闭残留覆盖层，杜绝旧覆盖层迟到的 cancel 误杀新会话
    if (!this.active) {
      this.windowBridge.closeOverlays()
    }
  }

  /**
   * 结果面板关闭、新首轮对话替换或应用退出时释放内存中的截图原图与 OCR 副本（AC-62）。
   */
  releaseSession(sessionId: string | null | undefined): void {
    if (!sessionId) return
    this.markSessionReleased(sessionId)
    const hadFallback = this.panelFallbackSnapshots.delete(sessionId)
    if (this.active && this.active.session.sessionId === sessionId) {
      this.active.released = true
      this.windowBridge.closeOverlays()
      this.active = null
      this.logger?.info('capture', { message: 'capture session released after result close' })
      return
    }
    if (hadFallback) {
      this.logger?.info('capture', {
        message: 'capture fallback snapshot released after result close',
      })
    }
  }

  private markSessionReleased(sessionId: string): void {
    this.releasedSessionIds.add(sessionId)
    if (this.releasedSessionIds.size > 64) {
      const oldest = this.releasedSessionIds.values().next().value
      if (oldest) this.releasedSessionIds.delete(oldest)
    }
  }

  private requireActiveRecord(sessionId: string): ActiveCaptureRecord {
    if (!this.active || this.active.session.sessionId !== sessionId) {
      throw new GlossaeError('E_CAPTURE_FAILED', '截图会话不存在或已结束，请重新截图', {
        retryable: true,
      })
    }
    return this.active
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
