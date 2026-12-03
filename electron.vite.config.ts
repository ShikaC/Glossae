import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }
const appVersion = pkg.version ?? '0.1.0'

export default defineConfig(({ mode }) => {
  const isProd = mode === 'production'

  return {
    main: {
      plugins: [externalizeDepsPlugin()],
      define: {
        __GLOSSAE_APP_VERSION__: JSON.stringify(appVersion),
      },
      build: {
        sourcemap: !isProd,
      },
      resolve: {
        alias: {
          '@core': resolve('src/core'),
          '@contracts': resolve('src/contracts'),
          '@main': resolve('src/main'),
        },
      },
    },
    preload: {
      // 渲染进程启用 sandbox: true，preload 只允许依赖 Electron 内置模块，本地通道常量需内联打包
      define: {
        __GLOSSAE_APP_VERSION__: JSON.stringify(appVersion),
      },
      build: {
        sourcemap: !isProd,
        rollupOptions: {
          external: ['electron'],
        },
      },
      resolve: {
        alias: {
          '@contracts': resolve('src/contracts'),
        },
      },
    },
    renderer: {
      build: {
        sourcemap: !isProd,
      },
      resolve: {
        alias: {
          '@contracts': resolve('src/contracts'),
          '@renderer': resolve('src/renderer'),
        },
      },
      plugins: [react()],
    },
  }
})
