import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }
const appVersion = pkg.version ?? '0.1.0'

const PROD_CSP_META =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'"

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
      plugins: [
        react(),
        ...(isProd
          ? [
              {
                name: 'glossae-prod-csp-meta',
                transformIndexHtml(html: string) {
                  return html.replace(
                    '<meta charset="UTF-8" />',
                    `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${PROD_CSP_META}" />`,
                  )
                },
              },
            ]
          : []),
      ],
    },
  }
})
