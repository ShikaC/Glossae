#!/usr/bin/env node
/**
 * 打包产物真实二进制与安全熔丝门禁（macOS + Windows）：
 * 1. 校验 app.asar / app.asar.unpacked 完整存在且跨平台冗余原生二进制已裁剪
 * 2. 校验最终可执行文件的 Electron Fuses 已锁定（禁用 RunAsNode / NODE_OPTIONS / --inspect，
 *    启用 OnlyLoadAppFromAsar 与 EnableEmbeddedAsarIntegrityValidation）
 * 3. macOS 额外校验 Info.plist 权限声明（AppleEvents、ScreenCapture）、图标、active-win 与 codesign 严格签名
 * 4. 若本地存在同版本 node_modules/electron 二进制（CI 环境必然存在），使用其对 app.asar / app.asar.unpacked
 *    执行完整原生模块与离线 OCR ONNX 推理冒烟（afterPack 亦已在锁定熔丝前直接用打包体执行过相同冒烟）
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses'

const repoRoot = process.cwd()
const releaseDir = path.join(repoRoot, 'release')

function findPackagedTarget() {
  if (process.platform === 'darwin') {
    const macDirs = ['mac-arm64', 'mac', 'mac-universal']
    for (const dir of macDirs) {
      const appPath = path.join(releaseDir, dir, 'Glossae.app')
      const exePath = path.join(appPath, 'Contents', 'MacOS', 'Glossae')
      const resourcesDir = path.join(appPath, 'Contents', 'Resources')
      if (fs.existsSync(exePath) && fs.existsSync(resourcesDir)) {
        return { platform: 'darwin', appPath, exePath, resourcesDir, fuseTarget: appPath }
      }
    }
  } else if (process.platform === 'win32') {
    const winDir = path.join(releaseDir, 'win-unpacked')
    const exePath = path.join(winDir, 'Glossae.exe')
    const resourcesDir = path.join(winDir, 'resources')
    if (fs.existsSync(exePath) && fs.existsSync(resourcesDir)) {
      return { platform: 'win32', appPath: winDir, exePath, resourcesDir, fuseTarget: exePath }
    }
  }
  return null
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`[verify-packaged-app] 校验失败: ${message}`)
  }
}

function assertNoDisallowedEntries(dirPath, disallowedTokens, label) {
  if (!fs.existsSync(dirPath)) return
  const entries = fs.readdirSync(dirPath)
  for (const entry of entries) {
    for (const token of disallowedTokens) {
      assert(!entry.includes(token), `${label} 残留跨平台冗余目录/文件: ${entry}`)
    }
  }
}

const target = findPackagedTarget()
assert(
  target !== null,
  `未在 ${releaseDir} 下找到当前平台（${process.platform}）的已解包应用目录，请先运行 electron-builder`,
)

const asarPath = path.join(target.resourcesDir, 'app.asar')
const unpackedDir = path.join(target.resourcesDir, 'app.asar.unpacked')
const unpackedModules = path.join(unpackedDir, 'node_modules')

assert(fs.existsSync(asarPath), `缺少 app.asar: ${asarPath}`)
assert(fs.existsSync(unpackedDir), `缺少 app.asar.unpacked: ${unpackedDir}`)

// 1. 校验必需的原生/模型目录已解包到 app.asar.unpacked
const requiredUnpackedDirs = [
  'better-sqlite3',
  'selection-hook',
  'onnxruntime-node',
  '@gutenye/ocr-node',
  '@gutenye/ocr-models/assets',
  'sharp',
  '@img',
]
for (const rel of requiredUnpackedDirs) {
  const full = path.join(unpackedModules, rel)
  assert(fs.existsSync(full), `缺少必需的 unpacked 目录: ${full}`)
}

// 2. 校验仅保留目标平台原生二进制，排除跨操作系统/跨架构冗余文件
const ortNapiDir = path.join(unpackedModules, 'onnxruntime-node', 'bin', 'napi-v6')
assert(fs.existsSync(ortNapiDir), `缺少 onnxruntime-node/bin/napi-v6: ${ortNapiDir}`)
const ortOsEntries = fs.readdirSync(ortNapiDir)
if (target.platform === 'darwin') {
  assert(ortOsEntries.includes('darwin'), `onnxruntime-node 缺少 darwin 二进制: ${ortOsEntries}`)
  assert(!ortOsEntries.includes('win32'), `macOS 包中残留 win32 onnxruntime 二进制`)
  assert(!ortOsEntries.includes('linux'), `macOS 包中残留 linux onnxruntime 二进制`)
  assert(!fs.existsSync(path.join(unpackedModules, 'koffi')), 'macOS 包不应包含未使用的 koffi')
  assert(
    !fs.existsSync(path.join(unpackedModules, '@koromix')),
    'macOS 包不应包含未使用的 @koromix',
  )
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'selection-hook', 'prebuilds'),
    ['win32-', 'linux-', 'darwin-x64'],
    'macOS selection-hook/prebuilds',
  )
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'better-sqlite3', 'prebuilds'),
    ['win32-', 'linux', 'darwin-x64'],
    'macOS better-sqlite3/prebuilds',
  )
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'active-win', 'lib', 'binding'),
    ['win32', 'linux', 'darwin-unknown-x64'],
    'macOS active-win/lib/binding',
  )
  assert(
    fs.existsSync(path.join(unpackedModules, 'active-win', 'main')),
    'macOS 包中缺少 active-win/main 可执行文件',
  )

  const infoPlist = path.join(target.appPath, 'Contents', 'Info.plist')
  const plistText = execFileSync('plutil', ['-p', infoPlist], { encoding: 'utf8' })
  for (const requiredKey of [
    'NSAppleEventsUsageDescription',
    'NSScreenCaptureUsageDescription',
    'LSUIElement',
    'CFBundleIconFile',
  ]) {
    assert(plistText.includes(requiredKey), `macOS Info.plist 缺少键: ${requiredKey}`)
  }

  const codesignRes = spawnSync('codesign', ['-dvvv', target.appPath], {
    encoding: 'utf8',
  })
  const codesignInfo = `${codesignRes.stdout ?? ''}\n${codesignRes.stderr ?? ''}`
  assert(
    codesignRes.status === 0,
    `codesign 检查失败（exit=${codesignRes.status}）:\n${codesignInfo}`,
  )
  assert(
    codesignInfo.includes('Identifier=com.glossae.app'),
    `macOS 包签名 Identifier 异常（未绑定 com.glossae.app）:\n${codesignInfo}`,
  )
  assert(
    !codesignInfo.includes('Info.plist=not bound'),
    `macOS 包签名未绑定 Info.plist，将导致系统辅助功能权限无法正常授权:\n${codesignInfo}`,
  )
  const verifyRes = spawnSync('codesign', ['--verify', '--deep', '--strict', target.appPath], {
    encoding: 'utf8',
  })
  assert(
    verifyRes.status === 0,
    `macOS 包 codesign 严格校验失败:\n${verifyRes.stdout ?? ''}\n${verifyRes.stderr ?? ''}`,
  )
} else if (target.platform === 'win32') {
  assert(ortOsEntries.includes('win32'), `onnxruntime-node 缺少 win32 二进制: ${ortOsEntries}`)
  assert(!ortOsEntries.includes('darwin'), `Windows 包中残留 darwin onnxruntime 二进制`)
  assert(!ortOsEntries.includes('linux'), `Windows 包中残留 linux onnxruntime 二进制`)
  assert(fs.existsSync(path.join(unpackedModules, 'koffi')), 'Windows 包中缺少 unpacked koffi 目录')
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'selection-hook', 'prebuilds'),
    ['darwin-', 'linux-', 'win32-arm64'],
    'Windows selection-hook/prebuilds',
  )
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'better-sqlite3', 'prebuilds'),
    ['darwin-', 'linux', 'win32-arm64'],
    'Windows better-sqlite3/prebuilds',
  )
  assertNoDisallowedEntries(
    path.join(unpackedModules, 'active-win', 'lib', 'binding'),
    ['darwin', 'linux', 'arm64'],
    'Windows active-win/lib/binding',
  )
}

// 3. 校验 Electron Fuses 安全熔丝已生效
const fuseConfig = await getCurrentFuseWire(target.fuseTarget)
assert(
  fuseConfig[FuseV1Options.RunAsNode] === FuseState.DISABLE,
  `Electron Fuse RunAsNode 未禁用（state=${String(fuseConfig[FuseV1Options.RunAsNode])}）`,
)
assert(
  fuseConfig[FuseV1Options.EnableNodeOptionsEnvironmentVariable] === FuseState.DISABLE,
  'Electron Fuse EnableNodeOptionsEnvironmentVariable 未禁用',
)
assert(
  fuseConfig[FuseV1Options.EnableNodeCliInspectArguments] === FuseState.DISABLE,
  'Electron Fuse EnableNodeCliInspectArguments 未禁用',
)
assert(
  fuseConfig[FuseV1Options.OnlyLoadAppFromAsar] === FuseState.ENABLE,
  'Electron Fuse OnlyLoadAppFromAsar 未启用',
)
assert(
  fuseConfig[FuseV1Options.EnableEmbeddedAsarIntegrityValidation] === FuseState.ENABLE,
  'Electron Fuse EnableEmbeddedAsarIntegrityValidation 未启用',
)

// 4. 若本地存在同版本 electron 开发二进制，额外再次执行一次离线 OCR 与原生模块 ABI 冒烟；
//    （生产二进制自身已通过 RunAsNode=DISABLE 锁定，且 afterPack 在锁定熔丝前已直接对其完成相同冒烟）
let devElectronPath = null
try {
  const req = createRequire(import.meta.url)
  const candidate = req('electron')
  if (typeof candidate === 'string' && fs.existsSync(candidate)) {
    devElectronPath = candidate
  }
} catch {
  devElectronPath = null
}

if (devElectronPath) {
  const probeScript = `
const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const asarDir = process.env.GLOSSAE_VERIFY_ASAR;
const asarMain = path.join(asarDir, 'out', 'main', 'index.js');
const resolveUnpacked = (p) => p.replace(/([/\\\\]app\\.asar)(?=[/\\\\])/i, '$1.unpacked');

(async () => {
  const req = createRequire(asarMain);

  const Database = req('better-sqlite3');
  const db = new Database(':memory:');
  db.exec("CREATE VIRTUAL TABLE t USING fts5(x); INSERT INTO t VALUES ('glossae');");
  const row = db.prepare('SELECT x FROM t WHERE t MATCH ?').get('glossae');
  db.close();
  if (!row || row.x !== 'glossae') {
    throw new Error('better-sqlite3 FTS5 query mismatch');
  }

  const sh = req('selection-hook');
  if (!sh) throw new Error('selection-hook export missing');
  const sharp = req('sharp');
  if (typeof sharp !== 'function') throw new Error('sharp export invalid');
  const ort = req('onnxruntime-node');
  if (!ort || typeof ort.InferenceSession !== 'function') {
    throw new Error('onnxruntime-node export invalid');
  }
  if (process.platform === 'win32') {
    const koffi = req('koffi');
    if (!koffi || typeof koffi.load !== 'function') {
      throw new Error('koffi export invalid');
    }
  }

  const ocrNodeEntry = req.resolve('@gutenye/ocr-node');
  const ocrModelsNodeEntry = req.resolve('@gutenye/ocr-models/node', {
    paths: [path.dirname(ocrNodeEntry), asarDir],
  });
  const assetsDir = resolveUnpacked(path.join(path.dirname(ocrModelsNodeEntry), 'assets'));
  const models = {
    detectionPath: path.join(assetsDir, 'ch_PP-OCRv4_det_infer.onnx'),
    recognitionPath: path.join(assetsDir, 'ch_PP-OCRv4_rec_infer.onnx'),
    dictionaryPath: path.join(assetsDir, 'ppocr_keys_v1.txt'),
  };
  for (const [key, filePath] of Object.entries(models)) {
    if (!filePath.includes('app.asar.unpacked') || !fs.existsSync(filePath)) {
      throw new Error('OCR model missing in app.asar.unpacked: ' + key + ' -> ' + filePath);
    }
  }
  const ocrMod = await import(pathToFileURL(ocrNodeEntry).href);
  const ocr = await ocrMod.default.create({ models });
  const rgba = Buffer.alloc(120 * 40 * 4, 255);
  const res = await ocr.detect({ data: rgba, width: 120, height: 40 });
  if (!res || !Array.isArray(res.texts)) {
    throw new Error('OCR detect returned unexpected shape: ' + JSON.stringify(res));
  }

  console.log(JSON.stringify({
    ok: true,
    electron: process.versions.electron,
    node: process.versions.node,
    abi: process.versions.modules,
    modelsDir: assetsDir,
    ocrResized: [res.resizedImageWidth, res.resizedImageHeight],
  }));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
  const output = execFileSync(devElectronPath, ['-e', probeScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      GLOSSAE_VERIFY_ASAR: asarPath,
    },
    timeout: 60000,
  })
  console.log(
    '[verify-packaged-app] 打包产物结构、Fuses 熔丝与原生/OCR 冒烟全部通过:',
    output.trim(),
  )
} else {
  console.log(
    '[verify-packaged-app] 打包产物结构、跨平台二进制裁剪与 Electron Fuses 熔丝校验全部通过（原生与 OCR 冒烟已由 afterPack 锁定前完成）',
  )
}
