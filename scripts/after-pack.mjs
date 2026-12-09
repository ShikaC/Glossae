import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses'

/**
 * electron-builder afterPack 钩子：
 * 1. 在关闭 RunAsNode 熔丝之前，直接使用刚打包出的 Electron 二进制（ELECTRON_RUN_AS_NODE=1）
 *    执行一次全量原生模块（better-sqlite3 FTS5、selection-hook、sharp、onnxruntime-node、win32 koffi）
 *    与离线 OCR ONNX 推理冒烟校验，确保打包产物 ABI 与 app.asar.unpacked 路径 100% 正常；
 * 2. 写入 Electron Fuses 安全熔丝，关闭 RunAsNode / NODE_OPTIONS / --inspect 注入入口，
 *    开启 OnlyLoadAppFromAsar 与 EnableEmbeddedAsarIntegrityValidation，阻断本机其他进程借壳继承
 *    Glossae 的 macOS TCC 权限与 safeStorage 钥匙串解密能力。
 */

const NATIVE_PROBE_SCRIPT = `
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

export default async function afterPack(context) {
  const platform = context.electronPlatformName
  const appName = context.packager.appInfo.productFilename
  let targetBinaryPath
  let resourcesDir

  if (platform === 'darwin') {
    const appBundle = path.join(context.appOutDir, `${appName}.app`)
    targetBinaryPath = appBundle
    resourcesDir = path.join(appBundle, 'Contents', 'Resources')
  } else if (platform === 'win32') {
    targetBinaryPath = path.join(context.appOutDir, `${appName}.exe`)
    resourcesDir = path.join(context.appOutDir, 'resources')
  } else {
    return
  }

  const executableForProbe =
    platform === 'darwin'
      ? path.join(targetBinaryPath, 'Contents', 'MacOS', appName)
      : targetBinaryPath
  const asarPath = path.join(resourcesDir, 'app.asar')

  // 1. 仅在本机构建同平台目标时运行熔丝前 ABI 与 OCR 冒烟校验
  if (
    platform === process.platform &&
    fs.existsSync(executableForProbe) &&
    fs.existsSync(asarPath)
  ) {
    const probeOut = execFileSync(executableForProbe, ['-e', NATIVE_PROBE_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        GLOSSAE_VERIFY_ASAR: asarPath,
      },
      timeout: 60000,
    })
    console.log('[after-pack] 熔丝前原生模块与 OCR 冒烟通过:', probeOut.trim())
  }

  // 2. 启用 Electron Fuses 安全熔丝（macOS 后续由 electron-builder / after-sign.mjs 统一签名）
  await flipFuses(targetBinaryPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  })
  console.log(`[after-pack] Electron Fuses 安全熔丝已生效: ${targetBinaryPath}`)
}
