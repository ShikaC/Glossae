import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildFullscreenDisplayRect, buildSingleDisplayRectFromDip } from '@contracts/facade'
import type {
  AppError,
  CaptureCompletion,
  CaptureSession,
  DisplayGeometry,
  Rect,
} from '@contracts/types'
import { AutoGrowTextarea } from '@renderer/components/AutoGrowTextarea'
import { GlobeIcon } from '@renderer/components/Icons'
import { useRuntimeConfig } from '@renderer/hooks/useRuntimeConfig'
import { useToast } from '@renderer/hooks/useToast'
import styles from './CaptureSurface.module.css'

/**
 * M2 多显示器截图覆盖层表面：
 * - 工具栏视觉规范与划词悬浮工具栏（ToolbarSurface）完全一致，自动适配系统浅/深色主题
 * - 仅 active owner 显示器渲染模式栏、操作工具栏、提问卡片与 OCR 确认面板（AC-71）
 * - 支持自由框选（region）与整屏抓取（fullscreen）（AC-31）
 * - 支持“解释图片”与“基于图片提问”（视觉直发 / 非视觉模型先警告并经本地 OCR 确认后发送）（AC-04 / AC-32）
 * - 严格按 imageRevision + ocrRevision 过滤迟到 OCR 结果（AC-62）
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
  const { config, configRef, isZh } = useRuntimeConfig({ transparent: true })
  const [session, setSession] = useState<CaptureSession | null>(null)
  const [activeDisplayId, setActiveDisplayId] = useState<number | null>(null)
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null)
  const [selectionRect, setSelectionRect] = useState<Rect | null>(null)
  const [completion, setCompletion] = useState<CaptureCompletion | null>(null)
  const [busyAction, setBusyAction] = useState<'capturing' | 'ocr' | 'explaining' | null>(null)
  const busyActionRef = useRef<'capturing' | 'ocr' | 'explaining' | null>(null)
  const setBusy = useCallback((next: 'capturing' | 'ocr' | 'explaining' | null) => {
    busyActionRef.current = next
    setBusyAction(next)
  }, [])
  const [askBoxOpen, setAskBoxOpen] = useState(false)
  const [questionText, setQuestionText] = useState('')
  const [ocrPanelMode, setOcrPanelMode] = useState<
    'extract' | 'confirmExplain' | 'askExplain' | null
  >(null)
  const [ocrText, setOcrText] = useState('')
  const [ocrError, setOcrError] = useState<AppError | null>(null)
  const {
    toast: statusMessage,
    showToast: showTempStatus,
    clearToast: clearStatusMessage,
  } = useToast(2800)
  const [webSearchOn, setWebSearchOn] = useState(false)

  const sessionRef = useRef<CaptureSession | null>(null)
  const completionRef = useRef<CaptureCompletion | null>(null)
  const askInputRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  useEffect(() => {
    completionRef.current = completion
  }, [completion])

  useEffect(() => {
    if (askBoxOpen) {
      askInputRef.current?.focus()
    }
  }, [askBoxOpen])

  const myDisplay: DisplayGeometry | null = useMemo(() => {
    if (!session) return null
    if (myDisplayId !== null) {
      const matched = session.displays.find((d) => d.displayId === myDisplayId)
      if (matched) return matched
    }
    return session.displays.find((d) => d.isPrimary) ?? session.displays[0] ?? null
  }, [session, myDisplayId])

  const effectiveDisplayId = myDisplay?.displayId ?? myDisplayId
  const effectiveDisplayIdRef = useRef<number | null>(effectiveDisplayId)
  useEffect(() => {
    effectiveDisplayIdRef.current = effectiveDisplayId
  }, [effectiveDisplayId])
  const isActiveOwner =
    session !== null && effectiveDisplayId !== null && activeDisplayId === effectiveDisplayId

  useEffect(() => {
    const unsubStart = window.glossae.on('capture:start', ({ session: nextSession }) => {
      sessionRef.current = nextSession
      completionRef.current = null
      setActiveDisplayId(null)
      const curCfg = configRef.current
      setWebSearchOn(
        Boolean(curCfg?.search.webSearch.enabled && curCfg.search.webSearch.trigger === 'auto'),
      )
      setSession(nextSession)
      setDragStart(null)
      setSelectionRect(null)
      setCompletion(null)
      setBusy(null)
      setAskBoxOpen(false)
      setQuestionText('')
      setOcrPanelMode(null)
      setOcrText('')
      setOcrError(null)
      clearStatusMessage()
    })

    const unsubActivate = window.glossae.on('capture:activate', ({ sessionId, displayId }) => {
      if (sessionRef.current && sessionRef.current.sessionId !== sessionId) return
      setActiveDisplayId(displayId)
      const selfDisplayId = effectiveDisplayIdRef.current
      if (selfDisplayId !== null && displayId !== selfDisplayId) {
        setDragStart(null)
        setSelectionRect(null)
      }
    })

    const unsubCompleted = window.glossae.on('capture:completed', (payload) => {
      if (sessionRef.current && sessionRef.current.sessionId !== payload.selection.sessionId) {
        return
      }
      completionRef.current = payload
      setCompletion(payload)
      setBusy(null)
      setAskBoxOpen(false)
      setQuestionText('')
      setOcrPanelMode(null)
      setOcrText('')
      setOcrError(null)
    })

    const unsubOcr = window.glossae.on('capture:ocrResult', (payload) => {
      const curSession = sessionRef.current
      const curCompletion = completionRef.current
      if (!curSession || curSession.sessionId !== payload.sessionId) return
      // AC-62：严格丢弃无当前截图或与当前 imageRevision / ocrRevision 不一致的过时 OCR 结果
      if (
        !curCompletion ||
        curCompletion.imageRevision !== payload.imageRevision ||
        curCompletion.ocrRevision !== payload.ocrRevision
      ) {
        return
      }
      setBusy(null)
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
      unsubStart()
      unsubActivate()
      unsubCompleted()
      unsubOcr()
    }
  }, [clearStatusMessage, configRef, setBusy])

  const submitFullscreen = useCallback(
    async (targetDisplay?: DisplayGeometry) => {
      const curSession = sessionRef.current
      const display = targetDisplay ?? myDisplay
      if (!curSession || !display || busyActionRef.current !== null) return
      const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
      setBusy('capturing')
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
        if (sessionRef.current?.sessionId !== curSession.sessionId) return
        setBusy(null)
        const appErr = err as AppError
        showTempStatus(appErr.message || (isZh ? '整屏抓取失败' : 'Fullscreen capture failed'))
      }
    },
    [myDisplay, isZh, setBusy, showTempStatus],
  )

  const submitRegion = useCallback(
    async (localRect: Rect) => {
      const curSession = sessionRef.current
      if (!curSession || !myDisplay || busyActionRef.current !== null) return
      const displayRect = buildSingleDisplayRectFromDip(localRect, myDisplay)
      if (!displayRect) {
        setSelectionRect(null)
        return
      }
      setBusy('capturing')
      try {
        await window.glossae.invoke('capture:complete', {
          sessionId: curSession.sessionId,
          displayRects: [displayRect],
          mode: 'region',
        })
      } catch (err) {
        if (sessionRef.current?.sessionId !== curSession.sessionId) return
        setBusy(null)
        const appErr = err as AppError
        showTempStatus(appErr.message || (isZh ? '截图抓取失败' : 'Capture failed'))
      }
    },
    [myDisplay, isZh, setBusy, showTempStatus],
  )

  const cancelledSessionIdRef = useRef<string | null>(null)

  const handleCancel = useCallback(() => {
    const curSession = sessionRef.current
    if (!curSession) {
      // capture:start 尚未送达或异常丢失时，按 Esc 仍必须能强制退出全屏顶层覆盖层，防止锁死桌面
      void window.glossae.invoke('capture:cancel', { sessionId: '__orphan__' }).catch(() => {
        window.close()
      })
      return
    }
    cancelledSessionIdRef.current = curSession.sessionId
    setDragStart(null)
    setSelectionRect(null)
    void window.glossae
      .invoke('capture:cancel', { sessionId: curSession.sessionId })
      .catch(() => undefined)
  }, [])

  const handleExplainInitial = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    setAskBoxOpen(false)
    const isVision = Boolean(config?.model.activeProfileVision)
    if (!isVision) {
      setOcrPanelMode('confirmExplain')
      setOcrError(null)
      setBusy('ocr')
    } else {
      setBusy('explaining')
    }
    try {
      await window.glossae.invoke('capture:explain', {
        sessionId: curSession.sessionId,
        enableWebSearch: webSearchOn,
      })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      if (!isVision) {
        setOcrPanelMode((prev) => (prev === 'confirmExplain' ? null : prev))
      }
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '发起解释失败' : 'Failed to explain'))
    }
  }, [config?.model.activeProfileVision, webSearchOn, isZh, setBusy, showTempStatus])

  const handleOpenAsk = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const isVision = Boolean(config?.model.activeProfileVision)
    if (isVision) {
      setAskBoxOpen((prev) => !prev)
      return
    }
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    // 非视觉模型：立刻展示非视觉警告横幅 + 问题输入框 + 触发本地 OCR 确认流程
    setAskBoxOpen(false)
    setOcrPanelMode('askExplain')
    setOcrError(null)
    setBusy('ocr')
    try {
      await window.glossae.invoke('capture:ocr', { sessionId: curSession.sessionId })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      const appErr = err as AppError
      setOcrError(appErr)
    }
  }, [config?.model.activeProfileVision, setBusy])

  const handleSubmitVisionAsk = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const q = questionText.trim()
    if (!q) {
      showTempStatus(
        isZh ? '请输入你想针对图片提出的问题' : 'Please enter a question about the image',
      )
      return
    }
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    setBusy('explaining')
    try {
      await window.glossae.invoke('capture:explain', {
        sessionId: curSession.sessionId,
        instruction: q,
        enableWebSearch: webSearchOn,
      })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '发送提问失败' : 'Failed to send question'))
    }
  }, [questionText, webSearchOn, isZh, setBusy, showTempStatus])

  const handleConfirmExplainWithOcr = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const trimmed = ocrText.trim()
    if (!trimmed) {
      showTempStatus(isZh ? '识别文本为空，请补充或重新识别' : 'OCR text is empty')
      return
    }
    const q = questionText.trim()
    if (ocrPanelMode === 'askExplain' && !q) {
      showTempStatus(isZh ? '请输入你想基于截图提出的问题' : 'Please enter your question')
      return
    }
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    setBusy('explaining')
    try {
      await window.glossae.invoke('capture:explain', {
        sessionId: curSession.sessionId,
        ocrText: trimmed,
        ...(q ? { instruction: q } : {}),
        enableWebSearch: webSearchOn,
      })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      const appErr = err as AppError
      showTempStatus(appErr.message || (isZh ? '发起解释失败' : 'Failed to explain'))
    }
  }, [ocrText, questionText, ocrPanelMode, webSearchOn, isZh, setBusy, showTempStatus])

  const handleRetryOcr = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    setOcrError(null)
    setBusy('ocr')
    try {
      await window.glossae.invoke('capture:ocr', { sessionId: curSession.sessionId })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      const appErr = err as AppError
      setOcrError(appErr)
    }
  }, [setBusy])

  const handleExtractText = useCallback(async () => {
    const curSession = sessionRef.current
    if (!curSession || busyActionRef.current !== null) return
    const capturedImageRev = completionRef.current?.imageRevision ?? null
    setAskBoxOpen(false)
    setOcrPanelMode('extract')
    setOcrError(null)
    setBusy('ocr')
    try {
      await window.glossae.invoke('capture:ocr', { sessionId: curSession.sessionId })
    } catch (err) {
      if (
        sessionRef.current?.sessionId !== curSession.sessionId ||
        (completionRef.current?.imageRevision ?? null) !== capturedImageRev
      ) {
        return
      }
      setBusy(null)
      const appErr = err as AppError
      setOcrError(appErr)
    }
  }, [setBusy])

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
    // 同步清空 completionRef，防止重选瞬间在途 OCR 回调命中旧版本号弹出旧图确认面板
    completionRef.current = null
    setCompletion(null)
    setSelectionRect(null)
    setDragStart(null)
    setAskBoxOpen(false)
    setQuestionText('')
    setOcrPanelMode(null)
    setOcrText('')
    setOcrError(null)
    setBusy(null)
  }, [setBusy])

  useEffect(() => {
    const onBlur = () => {
      setDragStart(null)
      // 拖拽尚未提交时窗口失焦同步清除残缺选区，避免滞留镂空框被 Enter 误提交；已进入 capturing 截屏阶段则保留选区框
      if (!completionRef.current && busyActionRef.current !== 'capturing') {
        setSelectionRect(null)
      }
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        handleCancel()
        return
      }
      const target = event.target as HTMLElement | null
      const inEditable = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT'
      if (event.key === 'Enter' && inEditable && (event.metaKey || event.ctrlKey)) {
        if (busyActionRef.current !== null) return
        event.preventDefault()
        if (ocrPanelMode) {
          void handleConfirmExplainWithOcr()
        } else if (askBoxOpen) {
          void handleSubmitVisionAsk()
        }
        return
      }
      if (
        event.key === 'Enter' &&
        !inEditable &&
        isActiveOwner &&
        !completion &&
        busyActionRef.current === null
      ) {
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
    handleSubmitVisionAsk,
    ocrPanelMode,
    askBoxOpen,
    isActiveOwner,
    completion,
    busyAction,
    selectionRect,
    submitRegion,
    submitFullscreen,
  ])

  const clampViewportPoint = (clientX: number, clientY: number) => ({
    x: Math.max(0, Math.min(window.innerWidth, clientX)),
    y: Math.max(0, Math.min(window.innerHeight, clientY)),
  })

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if (!isActiveOwner || ocrPanelMode || busyActionRef.current !== null) return
    if (event.target !== event.currentTarget) return

    const point = clampViewportPoint(event.clientX, event.clientY)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // ignore unsupported pointer capture
    }
    completionRef.current = null
    setCompletion(null)
    setAskBoxOpen(false)
    setQuestionText('')
    setOcrPanelMode(null)
    setOcrText('')
    setOcrError(null)
    setDragStart(point)
    setSelectionRect({ x: point.x, y: point.y, width: 0, height: 0 })
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return
    const cur = clampViewportPoint(event.clientX, event.clientY)
    setSelectionRect(normalizeLocalDragRect(dragStart, cur))
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return
    const curSessionId = sessionRef.current?.sessionId ?? null
    if (!isActiveOwner || (curSessionId && cancelledSessionIdRef.current === curSessionId)) {
      setDragStart(null)
      setSelectionRect(null)
      return
    }
    const cur = clampViewportPoint(event.clientX, event.clientY)
    const finalRect = normalizeLocalDragRect(dragStart, cur)
    setDragStart(null)
    if (finalRect.width < 12 || finalRect.height < 12) {
      setSelectionRect(null)
      return
    }
    setSelectionRect(finalRect)
    void submitRegion(finalRect)
  }

  const handlePointerCancel = () => {
    if (!dragStart) return
    setDragStart(null)
    setSelectionRect(null)
  }

  const toolbarStyle = useMemo(() => {
    if (!selectionRect) {
      return { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const approxWidth = 460
    const approxHeight = askBoxOpen ? 148 : 44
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
  }, [selectionRect, askBoxOpen])

  const showSelectionHole = Boolean(
    selectionRect && selectionRect.width >= 4 && selectionRect.height >= 4,
  )
  const isNonVisionConfirm = ocrPanelMode === 'confirmExplain' || ocrPanelMode === 'askExplain'

  return (
    <div
      className={`${styles.root} ${ocrPanelMode ? styles.rootPassive : ''}`}
      role="application"
      aria-label={isZh ? 'Glossae 截图覆盖层' : 'Glossae Capture Overlay'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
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
                    ? '已截取选区 · 当前为非视觉模型，解释/提问将先提取文字'
                    : 'Captured · Text-only model: OCR text will be extracted first'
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
          className={styles.actionToolbarStack}
          style={toolbarStyle}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div
            className={styles.actionToolbar}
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
                    ? '识别中…'
                    : 'OCR…'
                  : isZh
                    ? '解释图片'
                    : 'Explain Image'}
            </button>
            <button
              type="button"
              className={`${styles.barBtn} ${askBoxOpen ? styles.barBtnActive : ''}`}
              disabled={busyAction !== null}
              onClick={() => void handleOpenAsk()}
            >
              {isZh ? '提问' : 'Ask'}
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
              className={`${styles.barBtn} ${styles.barIconBtn} ${webSearchOn ? styles.barIconBtnWebActive : ''}`}
              aria-label={isZh ? '联网' : 'Web'}
              aria-pressed={webSearchOn}
              disabled={busyAction !== null}
              title={
                isZh
                  ? webSearchOn
                    ? '联网搜索已开启（点击关闭）'
                    : '联网搜索已关闭（开启后将在回答前联网查证截图中出现的网站、术语或专有名词）'
                  : webSearchOn
                    ? 'Web search enabled (click to disable)'
                    : 'Web search disabled (click to enable)'
              }
              onClick={() => setWebSearchOn((prev) => !prev)}
            >
              <GlobeIcon />
            </button>
            <span className={styles.divider} />
            <button
              type="button"
              className={styles.barBtn}
              disabled={busyAction !== null}
              onClick={handleReselect}
            >
              {isZh ? '重选' : 'Reselect'}
            </button>
            <button type="button" className={styles.barBtn} onClick={handleCancel}>
              {isZh ? '取消' : 'Cancel'}
            </button>
          </div>

          {askBoxOpen && (
            <div
              className={styles.askCard}
              role="region"
              aria-label={isZh ? '基于图片提问' : 'Ask about image'}
            >
              <div className={styles.askRow}>
                <AutoGrowTextarea
                  ref={askInputRef}
                  className={styles.askInput}
                  aria-label={isZh ? '图片提问输入框' : 'Image question input'}
                  maxHeight={120}
                  value={questionText}
                  onChange={(e) => setQuestionText(e.target.value)}
                  placeholder={
                    isZh
                      ? '输入你想针对这张图片提出的问题（Enter 发送，Shift+Enter 换行）'
                      : 'Ask a question about this image (Enter to send, Shift+Enter for newline)'
                  }
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      e.nativeEvent.keyCode !== 229
                    ) {
                      e.preventDefault()
                      e.stopPropagation()
                      if (busyActionRef.current === null) {
                        void handleSubmitVisionAsk()
                      }
                    }
                  }}
                />
                <button
                  type="button"
                  className={`${styles.cardBtn} ${styles.cardBtnPrimary}`}
                  disabled={busyAction !== null || !questionText.trim()}
                  onClick={() => void handleSubmitVisionAsk()}
                >
                  {busyAction === 'explaining'
                    ? isZh
                      ? '发送中…'
                      : 'Sending…'
                    : isZh
                      ? '发送'
                      : 'Send'}
                </button>
              </div>
              <div className={styles.askFooter}>
                <span className={styles.askHint}>
                  {isZh
                    ? '将连同当前截图发往视觉模型回答，可在结果面板继续多轮追问。'
                    : 'Sends your question with the captured image; continue chatting in the Result panel.'}
                </span>
                <label className={styles.webToggleLabel}>
                  <input
                    type="checkbox"
                    checked={webSearchOn}
                    onChange={(e) => setWebSearchOn(e.target.checked)}
                  />
                  <span>{isZh ? '联网查证' : 'Web Search'}</span>
                </label>
              </div>
            </div>
          )}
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
              {ocrPanelMode === 'askExplain'
                ? isZh
                  ? '基于截图提问（本地 OCR 确认）'
                  : 'Ask About Capture (Confirm OCR Text)'
                : ocrPanelMode === 'confirmExplain'
                  ? isZh
                    ? '确认识别文本后发送解释'
                    : 'Confirm OCR Text Before Explaining'
                  : isZh
                    ? '截图文字提取（本地 OCR）'
                    : 'Extracted Text (Local OCR)'}
            </h2>
          </div>

          {isNonVisionConfirm && (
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
            {isNonVisionConfirm
              ? isZh
                ? '请检查或修正下方识别出的文字后再发送给模型（Ctrl/Cmd + Enter 快捷发送）。'
                : 'Review or edit the extracted text below before sending (Ctrl/Cmd + Enter).'
              : isZh
                ? '以下文本由本地 OCR 提取，可直接编辑、复制或输入问题送入模型解释。'
                : 'Recognized locally via OCR. Edit, copy, or send with an optional question.'}
          </p>

          <label className={styles.questionField}>
            <span className={styles.questionLabel}>
              {ocrPanelMode === 'askExplain'
                ? isZh
                  ? '你的问题（必填）'
                  : 'Your Question (Required)'
                : isZh
                  ? '基于图片提问（可选）'
                  : 'Ask About Image (Optional)'}
            </span>
            <AutoGrowTextarea
              className={styles.askInput}
              aria-label={isZh ? '图片提问输入框' : 'Image question input'}
              maxHeight={110}
              value={questionText}
              onChange={(e) => setQuestionText(e.target.value)}
              placeholder={
                isZh
                  ? '例如：总结重点、解释这个报错原因、翻译图中内容（Shift+Enter 换行）…'
                  : 'e.g. Explain this error, summarize key points (Shift+Enter for newline)...'
              }
            />
          </label>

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
            <AutoGrowTextarea
              className={styles.ocrTextarea}
              aria-label={isZh ? 'OCR 可编辑文本框' : 'Editable OCR text'}
              maxHeight={260}
              value={ocrText}
              onChange={(e) => setOcrText(e.target.value)}
              placeholder={isZh ? '识别结果将显示在此处…' : 'Recognized text will appear here…'}
            />
          )}

          <div className={styles.ocrActions}>
            <label className={styles.webToggleLabel} style={{ marginRight: 'auto' }}>
              <input
                type="checkbox"
                checked={webSearchOn}
                onChange={(e) => setWebSearchOn(e.target.checked)}
              />
              <span>{isZh ? '发送前联网查证' : 'Search Web'}</span>
            </label>
            <button type="button" className={styles.cardBtn} onClick={handleReselect}>
              {isZh ? '重新框选' : 'Reselect'}
            </button>
            {ocrError ? (
              <button
                type="button"
                className={`${styles.cardBtn} ${styles.cardBtnPrimary}`}
                disabled={busyAction !== null}
                onClick={() => void handleRetryOcr()}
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
                  disabled={
                    busyAction !== null ||
                    !ocrText.trim() ||
                    (ocrPanelMode === 'askExplain' && !questionText.trim())
                  }
                  onClick={() => void handleConfirmExplainWithOcr()}
                >
                  {busyAction === 'explaining'
                    ? isZh
                      ? '发送中…'
                      : 'Sending…'
                    : questionText.trim()
                      ? isZh
                        ? '确认并提问'
                        : 'Confirm & Ask'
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
