import { useEffect, useState } from 'react'
import type { ThemeSetting } from '@contracts/types'

/**
 * 统一跨窗口主题同步工具与 React Hook：
 * - 实时订阅 prefers-color-scheme 变化，避免系统切换深浅色或从手动主题切回“跟随系统”时多窗口脱节
 * - 统一输出有效主题（light / dark），供侧边栏图标按钮与 documentElement.dataset.theme 共用
 */
export function getSystemPrefersDark(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  )
}

export function resolveEffectiveTheme(
  theme: ThemeSetting | undefined,
  systemPrefersDark: boolean,
): 'light' | 'dark' {
  if (theme === 'dark') return 'dark'
  if (theme === 'light') return 'light'
  return systemPrefersDark ? 'dark' : 'light'
}

export function applyDocumentTheme(theme: ThemeSetting, systemPrefersDark?: boolean): void {
  const prefersDark = systemPrefersDark ?? getSystemPrefersDark()
  document.documentElement.dataset.theme = resolveEffectiveTheme(theme, prefersDark)
}

export function useDocumentTheme(theme: ThemeSetting | undefined): 'light' | 'dark' {
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => getSystemPrefersDark())

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const effectiveTheme = resolveEffectiveTheme(theme, systemPrefersDark)

  useEffect(() => {
    if (theme) {
      document.documentElement.dataset.theme = effectiveTheme
    }
  }, [theme, effectiveTheme])

  return effectiveTheme
}
