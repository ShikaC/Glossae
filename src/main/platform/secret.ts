import { safeStorage } from 'electron'
import type { SecretPort } from '@core/ports/index'

/**
 * 基于 Electron safeStorage 的本地密钥加密适配器（macOS Keychain / Windows DPAPI）。
 * 明文密钥仅在主进程内存中短暂出现，落盘使用 Base64 编码密文。
 */
export class ElectronSecretAdapter implements SecretPort {
  isAvailable(): boolean {
    return safeStorage.isEncryptionAvailable()
  }

  encrypt(plaintext: string): string {
    if (!this.isAvailable()) {
      throw new Error('系统安全存储当前不可用，无法加密保存 API 密钥')
    }
    const encrypted = safeStorage.encryptString(plaintext)
    return encrypted.toString('base64')
  }

  decrypt(ciphertext: string): string {
    if (!this.isAvailable()) {
      throw new Error('系统安全存储当前不可用，无法解密 API 密钥')
    }
    const buffer = Buffer.from(ciphertext, 'base64')
    return safeStorage.decryptString(buffer)
  }
}
