/// <reference types="vite/client" />

import type { GlossaeBridgeApi } from '@contracts/ipc'

declare global {
  interface Window {
    glossae: GlossaeBridgeApi
  }
}

export {}
