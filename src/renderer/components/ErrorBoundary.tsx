import { Component, type ErrorInfo, type ReactNode } from 'react'

interface ErrorBoundaryProps {
  children: ReactNode
  surfaceName?: string
}

interface ErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

/**
 * 渲染进程通用错误边界：
 * 捕获任意子树渲染期异常，避免单条畸形数据导致单实例隐藏复用窗口永久白屏死锁，
 * 提供脱敏错误摘要与“重试渲染 / 重新加载窗口”恢复入口。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const raw = error?.message?.trim() || 'Unexpected rendering error'
    return {
      hasError: true,
      errorMessage: raw.slice(0, 200),
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 仅由边界态展示脱敏摘要，不在控制台泄漏完整业务数据
    void _error
    void _info
  }

  override componentDidMount(): void {
    window.addEventListener('keydown', this.handleWindowKeyDown)
  }

  override componentWillUnmount(): void {
    window.removeEventListener('keydown', this.handleWindowKeyDown)
  }

  private handleWindowKeyDown = (e: KeyboardEvent): void => {
    if (!this.state.hasError) return
    if (e.key === 'Escape') {
      e.preventDefault()
      this.handleCloseWindow()
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  private handleReload = (): void => {
    window.location.reload()
  }

  private handleCloseWindow = (): void => {
    const surface = this.props.surfaceName
    if (surface === 'search') {
      void window.glossae?.invoke('search:close').catch(() => window.close())
      return
    }
    if (surface === 'review') {
      void window.glossae?.invoke('review:close').catch(() => window.close())
      return
    }
    window.close()
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }

    const isZh = (document.documentElement.lang || navigator.language || '').startsWith('zh')
    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '12px',
          minHeight: '100vh',
          padding: '24px',
          textAlign: 'center',
          background: 'var(--bg-surface, #f7f8fa)',
          color: 'var(--text-primary, #1f2328)',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 600 }}>
          {isZh ? '界面渲染出现异常' : 'Something went wrong while rendering'}
        </h2>
        <p
          style={{
            margin: 0,
            maxWidth: '420px',
            fontSize: '13px',
            opacity: 0.78,
            wordBreak: 'break-word',
          }}
        >
          {this.state.errorMessage}
        </p>
        <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
          <button
            type="button"
            onClick={this.handleReset}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: '1px solid rgba(128, 128, 128, 0.35)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            {isZh ? '重试渲染' : 'Try Again'}
          </button>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: 'none',
              background: '#2563eb',
              color: '#ffffff',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            {isZh ? '重新加载窗口' : 'Reload Window'}
          </button>
          <button
            type="button"
            onClick={this.handleCloseWindow}
            style={{
              padding: '6px 14px',
              borderRadius: '6px',
              border: '1px solid rgba(128, 128, 128, 0.35)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '13px',
            }}
          >
            {isZh ? '关闭窗口 (Esc)' : 'Close Window (Esc)'}
          </button>
        </div>
      </div>
    )
  }
}
