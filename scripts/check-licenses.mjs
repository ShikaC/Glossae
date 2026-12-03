#!/usr/bin/env node
/**
 * 生产依赖许可证白名单核查脚本（PROJECT-SPEC 12.4）：
 * - 基线白名单：MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC 及等价宽松许可
 * - 显式登记一项动态链接传递例外：@img/sharp-libvips-*（LGPL-3.0-or-later，
 *   通过 sharp 动态链接原生共享库，符合 LGPL-3.0 第 4 条对 MIT 应用的合规要求）
 * - 发现白名单外许可证立即返回非零退出码阻断 CI
 */
import { execFileSync } from 'node:child_process'

const ALLOWED_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'Unlicense',
  'boost',
  'BSL-1.0',
  '(MIT OR CC0-1.0)',
  '(MIT OR Apache-2.0)',
  '(ISC OR MIT)',
])

/**
 * 允许动态链接的受限传递依赖登记表（仅限精确包名前缀与对应许可证）
 */
const ALLOWED_DYNAMIC_EXCEPTIONS = [
  {
    packagePrefix: '@img/sharp-libvips-',
    license: 'LGPL-3.0-or-later',
    reason: 'sharp 动态链接的 libvips 预编译共享库，独立于应用 MIT 源码分发（LGPL-3.0 §4）',
  },
]

const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const raw = execFileSync(pnpmCmd, ['licenses', 'list', '--json', '--prod'], {
  encoding: 'utf8',
  maxBuffer: 20 * 1024 * 1024,
})

const grouped = JSON.parse(raw)
const violations = []
const notedExceptions = []
let totalPackages = 0

for (const [license, packages] of Object.entries(grouped)) {
  if (!Array.isArray(packages)) continue
  totalPackages += packages.length
  if (ALLOWED_LICENSES.has(license)) continue

  for (const pkg of packages) {
    const matchedException = ALLOWED_DYNAMIC_EXCEPTIONS.find(
      (ex) => ex.license === license && String(pkg.name || '').startsWith(ex.packagePrefix),
    )
    if (matchedException) {
      notedExceptions.push({
        name: pkg.name,
        versions: pkg.versions,
        license,
        reason: matchedException.reason,
      })
    } else {
      violations.push({
        name: pkg.name,
        versions: pkg.versions,
        license,
      })
    }
  }
}

if (violations.length > 0) {
  console.error('[check-licenses] 发现未授权的生产依赖许可证:')
  for (const v of violations) {
    console.error(`  - ${v.name}@${(v.versions || []).join(',')} (${v.license})`)
  }
  process.exit(1)
}

console.log(
  `[check-licenses] 生产依赖许可证核查通过（共 ${totalPackages} 个包，登记动态链接例外 ${notedExceptions.length} 项）`,
)
for (const ex of notedExceptions) {
  console.log(`  * [已登记例外] ${ex.name} (${ex.license}): ${ex.reason}`)
}
