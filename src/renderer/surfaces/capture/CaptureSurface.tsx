import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildFullscreenDisplayRect, buildSingleDisplayRectFromDip } from '@contracts/facade'
import type {
  AppError,
  CaptureCompletion,
  CaptureSession,
  DisplayGeometry,
  Rect,
  RuntimeConfigView,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import styles from './CaptureSurface.module.css'

/**
 * M2 多显示器截图覆盖层表面：
 * - 仅 active owner 显示器渲染模式栏、操作工具栏与 OCR 确认面板（AC-71）
 * - 支持自由框选（region）与整屏抓取（fullscreen）（AC-31）
 * - 严格按 imageRevision + ocrRevision 过滤迟到 OCR 结果（AC-62）
 * - 支持非视觉模型 OCR 确认后发送（AC-04 / AC-32）与提取文字复制（AC-49）
 */

function resolveDisplayIdFromQuery(): number | null {
  const raw = new URLSearchParams(window.location.search).get('displayId')
  if (!raw) return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

function normalizeLocalDragRect(
  start: { x: number; y: number },
  end: { x: number; y: number },
): Rect {
  const x = Math.min(start.x, end.x)
  const y = Math.min(start.y, end.y)
  return {
    x,
    y,
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

export function CaptureSurface() {
  const myDisplayId = useMemo(() => resolveDisplayIdFromQuery(), [])
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [session, setSession] = useState<CaptureSession | null>(null)
  const [activeDisplayId, setActiveDisplayId] = useState<number | null>(null)
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null)
  const [selectionRect, setSelectionRect] = useState<Rect | null>(null)
  const [completion, setCompletion] = useState<CaptureCompletion | null>(null)
  const [busyAction, setBusyAction] = useState<'capturing' | 'ocr' | 'explaining' | null>(null)
  const [ocrPanelMode, setOcrPanelMode] = useState<'extract' | 'confirmExplain' | null>(null)
  const [ocrText, setOcrText] = useState('')
  const [ocrError, setOcrError] = useState<AppError | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)

  const sessionRef = useRef<CaptureSession | null>(null)
  const completionRef = useRef<CaptureCompletion | null>(null)

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  useEffect(() => {
    completionRef.current = completion
  }, [completion])

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

  const myDisplay: DisplayGeometry | null = useMemo(() => {
    if (!session) return null
    if (myDisplayId !== null) {
      const matched = session.displays.find((d) => d.displayId === myDisplayId)
      if (matched) return matched
    }
    return session.displays.find((d) => d.isPrimary) ?? session.displays[0] ?? null
  }, [session, myDisplayId])

  const effectiveDisplayId = myDisplay?.displayId ?? myDisplayId
  const isActiveOwner =
    session !== null && effectiveDisplayId !== null && activeDisplayId === effectiveDisplayId

  const showTempStatus = useCallback((msg: string) => {
    setStatusMessage(msg)
    window.setTimeout(() => {
      setStatusMessage((prev) => (prev === msg ? null : prev))
    }, 2800)
  }, [])

  useEffect(() => {
    document.documentElement.dataset.transparent = 'true'
    let alive = true

    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((view) => {
        if (alive) setConfig(view)
      })
      .catch(() => undefined)

    const unsubConfig = window.glossae.on('app:runtimeConfigChanged', (next) => {
      setConfig(next)
    })

    const unsubStart = window.glossae.on('capture:start', ({ session: nextSession }) => {
      sessionRef.current = nextSession
      completionRef.current = null
      setSession(nextSession)
      setDragStart(null)
      setSelectionRect(null)
      setCompletion(null)
      setBusyAction(null)
      setOcrPanelMode(null)
      setOcrText('')
      setOcrError(null)
      setStatusMessage(null)
    })

    const unsubActivate = window.glossae.on('capture:activate', ({ sessionId, displayId }) => {
      if (sessionRef.current && sessionRef.current.sessionId !== sessionId) return
      setActiveDisplayId(displayId)
    })

    const unsubCompleted = window.glossae.on('capture:completed', (payload) => {
      if (sessionRef.current && sessionRef.current.sessionId !== payload.selection.sessionId) {
        return
      }
      completionRef.current = payload
      setCompletion(payload)
      setBusyAction(null)
      setOcrPanelMode(null)
      setOcrText('')
      setOcrError(null)
    })

    const unsubOcr = window.glossae.on('capture:ocrResult', (payload) => {
      const curSession = sessionRef.current
      const curCompletion = completionRef.current
      if (!curSession || curSession.sessionId !== payload.sessionId) return
      // AC-62：严格丢弃与当前 imageRevision / ocrRevision 不一致的过时 OCR 结果
      if (
        curCompletion &&
        (curCompletion.imageRevision !== payload.imageRevision ||
          curCompletion.ocrRevision !== payload.ocrRevision)
      ) {
        return
      }
      setBusyAction(null)
      if (payload.error) {
        setOcrError(payload.error)
        setOcrPanelMode((prev) => prev ?? 'extract')
        return
      }
      setOcrError(null)
      setOcrText(payload.text ?? '')
      setOcrPanelMode((prev) => prev ?? 'extract')
    })

    return () => {
      alive = false
      delete document.documentElement.dataset.transparent
      unsubConfig()
      unsubStart()
      unsubActivate()
      unsubCompleted()
      unsubOcr()
    }
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
    if (config) {
      const prefersDark =
        typeof window !== 'undefined' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.dataset.theme =
        config.theme === 'system' ? (prefersDark ? 'dark' : 'light') : config.theme
    }
  }, [locale, config])

  const submitFullscreen = useCallback(
    async (targetDisplay?: DisplayGeometry) => {
      const curSession = sessionRef.current
      const display = targetDisplay ?? myDisplay
      if (!curSession || !display) return
      const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
      setBusyAction('capturing')
      setSelectionRect({
        x: 0,
        y: 0,
        width: Math.round(display.bounds.width / scale),
        height: Math.round(display.bounds.height / scale),
      })
      try {
        const displayRect = buildFullscreenDisplayRect(display)
        await window.glossae.invoke('capture:complete', {
          sessionId: curSession.sessionId,
          displayRects: [displayRect],
          mode: 'fullscreen',
        })
      } catch (err) {
        setBusyAction(null)
        const appErr = err as AppError
        showTempStatus(appErr.message || (isZh ? '整屏抓取失败' : 'Fullscreen capture failed'))
      }
    },
    [myDisplay, isZh, showTempStatus],
  )

  const submitRegion = useCallback(
    async (localRect: Rect) => {
      const curSession = sessionRef.current
      if (!curSession || !myDisplay) return
      const displayRect = buildSingleDisplayRectFromDip(localRect, myDisplay)
      if (!displayRect) {
        setSelectionRect(null)
        return
      }
      setBusyAction('capturing')
      try {
        await window.glossae.invoke('capture:complete', {
          sessionId: curSession.sessionId,
          displayRects: [displayRect],
          mode: 'region',
        })
      } catch (err) {
        setBusyAction(null)
        const appErr = err as AppError
        showTempStatus(appErr.message || (isZh ? '截图抓取失败' : 'Capture failed'))
      }
    },
    [myDisplay, isZh, showTempStatus],
  )

  const handleCancel = useCallback(() => {
    const curSession = sessionRef.current
    if (!curSession) return
    void window.glossae.invoke('capture:cancel', { sessionId: curSession.sessionId })
  }, [])

  const handleExplainInitial = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession) return
    const isVision = Boolean(config?.model.activeProfileVision)
    if (!isVision) {
      setOcrPanelMode('confirmExplain')
      setOcrError(null)
      setBusyAction('ocr')
    } else {
      setBusyAction('explaining')
    }
    try {
      await window.glossae.invoke('capture:explain', { sessionId: curSession.sessionId })
    } catch (err) {
      setBusyAction(null)
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '发起解释失败' : 'Failed to explain'))
    }
  }, [config?.model.activeProfileVision, isZh, showTempStatus])

  const handleConfirmExplainWithOcr = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession) return
    const trimmed = ocrText.trim()
    if (!trimmed) {
      showTempStatus(isZh ? '识别文本为空，请补充或重新识别' : 'OCR text is empty')
      return
    }
    setBusyAction('explaining')
    try {
      await window.glossae.invoke('capture:explain', {
        sessionId: curSession.sessionId,
        ocrText: trimmed,
      })
    } catch (err) {
      setBusyAction(null)
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '发起解释失败' : 'Failed to explain'))
    }
  }, [ocrText, isZh, showTempStatus])

  const handleExtractText = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession) return
    setOcrPanelMode('extract')
    setOcrError(null)
    setBusyAction('ocr')
    try {
      await window.glossae.invoke('capture:ocr', { sessionId: curSession.sessionId })
    } catch (err) {
      setBusyAction(null)
      const appErr = err as AppError
      setOcrError(appErr)
    }
  }, [])

  const handleCopyImage = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession) return
    try {
      await window.glossae.invoke('capture:copyImage', { sessionId: curSession.sessionId })
    } catch (err) {
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '复制图片失败' : 'Copy image failed'))
    }
  }, [isZh, showTempStatus])

  const handleCopyOcrText = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession) return
    try {
      await window.glossae.invoke('capture:copyText', {
        sessionId: curSession.sessionId,
        text: ocrText,
      })
    } catch (err) {
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '复制文字失败' : 'Copy text failed'))
    }
  }, [ocrText, isZh, showTempStatus])

  const handleReselect = useCallback(() => {
    setCompletion(null)
    setSelectionRect(null)
    setDragStart(null)
    setOcrPanelMode(null)
    setOcrText('')
    setOcrError(null)
    setBusyAction(null)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        handleCancel()
        return
      }
      const target = event.target as HTMLElement | null
      const inTextarea = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT'
      if (event.key === 'Enter' && inTextarea && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void handleConfirmExplainWithOcr()
        return
      }
      if (event.key === 'Enter' && !inTextarea && isActiveOwner && !completion && !busyAction) {
        event.preventDefault()
        if (selectionRect && selectionRect.width >= 12 && selectionRect.height >= 12) {
          void submitRegion(selectionRect)
        } else {
          void submitFullscreen()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    handleCancel,
    handleConfirmExplainWithOcr,
    isActiveOwner,
    completion,
    busyAction,
    selectionRect,
    submitRegion,
    submitFullscreen,
  ])

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if (ocrPanelMode || busyAction) return
    if (event.target !== event.currentTarget) return

    const point = { x: event.clientX, y: event.clientY }
    setCompletion(null)
    setOcrPanelMode(null)
    setOcrText('')
    setOcrError(null)
    setDragStart(point)
    setSelectionRect({ x: point.x, y: point.y, width: 0, height: 0 })
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return
    setSelectionRect(normalizeLocalDragRect(dragStart, { x: event.clientX, y: event.clientY }))
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return
    const finalRect = normalizeLocalDragRect(dragStart, { x: event.clientX, y: event.clientY })
    setDragStart(null)
    if (finalRect.width < 12 || finalRect.height < 12) {
      setSelectionRect(null)
      return
    }
    setSelectionRect(finalRect)
    void submitRegion(finalRect)
  }

  const toolbarStyle = useMemo(() => {
    if (!selectionRect) {
      return { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const approxWidth = 410
    const approxHeight = 46
    const desiredLeft = Math.min(
      Math.max(12, selectionRect.x + selectionRect.width - approxWidth),
      Math.max(12, vw - approxWidth - 12),
    )
    const spaceBelow = vh - (selectionRect.y + selectionRect.height)
    const desiredTop =
      spaceBelow >= approxHeight + 16
        ? selectionRect.y + selectionRect.height + 10
        : Math.max(68, selectionRect.y - approxHeight - 10)
    return { left: `${Math.round(desiredLeft)}px`, top: `${Math.round(desiredTop)}px` }
  }, [selectionRect])

  const showSelectionHole = Boolean(
    selectionRect && selectionRect.width >= 4 && selectionRect.height >= 4,
  )

  return (
    <div
      className={`${styles.root} ${ocrPanelMode ? styles.rootPassive : ''}`}
      role="application"
      aria-label={isZh ? 'Glossae 截图覆盖层' : 'Glossae Capture Overlay'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {!showSelectionHole && <div className={styles.fullDim} />}

      {showSelectionHole && selectionRect && (
        <div
          className={styles.selectionHole}
          style={{
            left: `${Math.round(selectionRect.x)}px`,
            top: `${Math.round(selectionRect.y)}px`,
            width: `${Math.round(selectionRect.width)}px`,
            height: `${Math.round(selectionRect.height)}px`,
          }}
        >
          <span className={styles.sizeBadge}>
            {Math.round(selectionRect.width)} × {Math.round(selectionRect.height)}
          </span>
        </div>
      )}

      {isActiveOwner && !ocrPanelMode && (
        <div
          className={styles.topBar}
          onPointerDown={(e) => e.stopPropagation()}
          role="toolbar"
          aria-label={isZh ? '截图模式栏' : 'Capture Mode Bar'}
        >
          <span className={styles.hintText}>
            {busyAction === 'capturing'
              ? isZh
                ? '正在截取画面…'
                : 'Capturing…'
              : completion
                ? config?.model.activeProfileVision === false
                  ? isZh
                    ? '已截取选区 · 当前为非视觉模型，解释图片将先提取文字'
                    : 'Captured · Text-only model: Explain Image will extract OCR text first'
                  : isZh
                    ? '已截取选区，请选择后续操作'
                    : 'Region captured, choose an action'
                : isZh
                  ? '拖拽框选区域，或按 Enter 截取整屏（Esc 取消）'
                  : 'Drag to select region, Enter for fullscreen (Esc to cancel)'}
          </span>
          <span className={styles.divider} />
          <button
            type="button"
            className={styles.barBtn}
            disabled={busyAction !== null}
            onClick={() => void submitFullscreen()}
          >
            {isZh ? '截取当前屏' : 'Capture Screen'}
          </button>
          <button type="button" className={styles.barBtn} onClick={handleCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
        </div>
      )}

      {isActiveOwner && completion && !ocrPanelMode && (
        <div
          className={styles.actionToolbar}
          style={toolbarStyle}
          onPointerDown={(e) => e.stopPropagation()}
          role="toolbar"
          aria-label={isZh ? '截图操作工具栏' : 'Capture Action Toolbar'}
        >
          <button
            type="button"
            className={styles.barBtn}
            disabled={busyAction !== null}
            onClick={() => void handleExplainInitial()}
          >
            {busyAction === 'explaining'
              ? isZh
                ? '启动中…'
                : 'Starting…'
              : busyAction === 'ocr'
                ? isZh
                  ? '识别文字中…'
                  : 'Running OCR…'
                : isZh
                  ? '解释图片'
                  : 'Explain Image'}
          </button>
          <button
            type="button"
            className={styles.barBtn}
            disabled={busyAction !== null}
            onClick={() => void handleExtractText()}
          >
            {isZh ? '提取文字' : 'Extract Text'}
          </button>
          <button
            type="button"
            className={styles.barBtn}
            disabled={busyAction !== null}
            onClick={() => void handleCopyImage()}
          >
            {isZh ? '复制图片' : 'Copy Image'}
          </button>
          <button
            type="button"
            className={styles.barBtn}
            disabled={busyAction !== null}
            onClick={handleReselect}
          >
            {isZh ? '重新框选' : 'Reselect'}
          </button>
          <button type="button" className={styles.barBtn} onClick={handleCancel}>
            {isZh ? '取消' : 'Cancel'}
          </button>
        </div>
      )}

      {isActiveOwner && ocrPanelMode && (
        <div
          className={styles.ocrCard}
          role="dialog"
          aria-label={isZh ? 'OCR 识别结果' : 'OCR Result'}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className={styles.ocrHeader}>
            <h2 className={styles.ocrTitle}>
              {ocrPanelMode === 'confirmExplain'
                ? isZh
                  ? '确认识别文本后发送解释'
                  : 'Confirm OCR Text Before Explaining'
                : isZh
                  ? '截图文字提取（本地 OCR）'
                  : 'Extracted Text (Local OCR)'}
            </h2>
          </div>

          {ocrPanelMode === 'confirmExplain' && (
            <div className={styles.ocrWarningBanner} role="alert">
              <span className={styles.ocrWarningIcon} aria-hidden="true">
                ⚠
              </span>
              <span>
                {isZh
                  ? '当前模型为非视觉模型，无法直接解析图片。接下来将通过本地 OCR 提取截图中的文字，由你确认后以纯文本方式发送解释。'
                  : 'Warning: The active model is text-only and cannot process images directly. Glossae will extract text via local OCR first and send your confirmed text for explanation.'}
              </span>
            </div>
          )}

          <p className={styles.ocrSub}>
            {ocrPanelMode === 'confirmExplain'
              ? isZh
                ? '请检查或修正下方识别出的文字后再发送给模型（Ctrl/Cmd + Enter 快捷发送）。'
                : 'Review or edit the extracted text below before sending (Ctrl/Cmd + Enter).'
              : isZh
                ? '以下文本由本地 OCR 提取，可直接编辑、复制或送入模型解释。'
                : 'Recognized locally via OCR. Edit, copy, or send to explain.'}
          </p>

          {busyAction === 'ocr' && (
            <div className={styles.ocrSub}>
              {isZh ? '正在本地识别截图中的文字…' : 'Recognizing text locally…'}
            </div>
          )}

          {ocrError && (
            <div className={styles.ocrErrorBox} role="alert">
              <strong>{ocrError.code}</strong>: {ocrError.message}
            </div>
          )}

          {!ocrError && busyAction !== 'ocr' && (
            <textarea
              className={styles.ocrTextarea}
              aria-label={isZh ? 'OCR 可编辑文本框' : 'Editable OCR text'}
              value={ocrText}
              onChange={(e) => setOcrText(e.target.value)}
              placeholder={isZh ? '识别结果将显示在此处…' : 'Recognized text will appear here…'}
            />
          )}

          <div className={styles.ocrActions}>
            <button type="button" className={styles.cardBtn} onClick={handleReselect}>
              {isZh ? '重新框选' : 'Reselect'}
            </button>
            {ocrError ? (
              <button
                type="button"
                className={`${styles.cardBtn} ${styles.cardBtnPrimary}`}
                disabled={busyAction !== null}
                onClick={() => void handleExtractText()}
              >
                {isZh ? '重试识别' : 'Retry OCR'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.cardBtn}
                  disabled={busyAction !== null || !ocrText.trim()}
                  onClick={() => void handleCopyOcrText()}
                >
                  {isZh ? '复制文字' : 'Copy Text'}
                </button>
                <button
                  type="button"
                  className={`${styles.cardBtn} ${styles.cardBtnPrimary}`}
                  disabled={busyAction !== null || !ocrText.trim()}
                  onClick={() => void handleConfirmExplainWithOcr()}
                >
                  {busyAction === 'explaining'
                    ? isZh
                      ? '发送中…'
                      : 'Sending…'
                    : isZh
                      ? '确认并解释'
                      : 'Confirm & Explain'}
                </button>
              </>
            )}
            <button type="button" className={styles.cardBtn} onClick={handleCancel}>
              {isZh ? '取消' : 'Cancel'}
            </button>
          </div>
        </div>
      )}

      {statusMessage && (
        <div className={styles.statusToast} role="status">
          {statusMessage}
        </div>
      )}
    </div>
  )
}
