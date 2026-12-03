# Glossae

**A local-first desktop reading assistant for macOS and Windows** — select text or capture a region in any app to get context-grounded streaming explanations, offline local OCR, hybrid web verification, and curated glossary sync to SQLite & Obsidian.

[简体中文](README.md) | English

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg)](#status)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%2B%20React%20%2B%20TypeScript-61dafb.svg)](#architecture)

---

## Highlights

- **System-Wide Selection & Context Pipeline (L0–L4)**: Select text in any browser, PDF reader, or editor to trigger **Explain, Translate, Summarize, Summarize Full Document, or Summarize Link** from a floating toolbar. Context layers (selection, source app/window metadata, surrounding local OCR, readable page extraction, and overlapping long-document chunks) are budget-packed automatically, with one-click **Return to Source**.
- **Multi-Display Screenshot & Offline Local OCR**: Capture across displays with `CommandOrControl+Shift+G` and run in-memory offline OCR via `@gutenye/ocr-node` (PaddleOCR + ONNX Runtime). Supports both direct vision models and editable OCR text channels with automatic fallback and zero capture image disk writes by default.
- **Isolated Floating Search Window**: Runs in a dedicated `persist:search` partition with customizable search engines, SSRF-guarded Mozilla Readability content extraction, and one-click "Explain Current Page".
- **BYOK Multi-Protocol AI & Hybrid Web Verification**: Streams from OpenAI-compatible and Anthropic Messages endpoints with `safeStorage`-encrypted API keys. Supports DuckDuckGo (keyless), SearXNG, Tavily, and Brave hybrid web search with collapsible reference sources.
- **Workspace Archive & Local Glossary / Obsidian Sync**: Review terms in a dedicated review window before persisting strictly in `JSONL → Obsidian → SQLite FTS5` order. Preserves existing Obsidian user frontmatter and content outside managed blocks, and feeds approved personal terms back into future explanations.

## Screenshots

<table>
  <tr>
    <td width="46%" valign="top">
      <img src="docs/assets/result-panel.png" alt="Glossae Floating Result Panel" />
      <p align="center"><sub>Floating Result Panel: context-grounded streaming explanation, evidence quote & follow-up chat</sub></p>
    </td>
    <td width="54%" valign="top">
      <img src="docs/assets/review-window.png" alt="Glossae Term Review Window" />
      <p align="center"><sub>Review Window: domain & site tags, duplicate merge controls & approval workflow</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/workspace-knowledge.png" alt="Glossae Workspace & Local Glossary" />
      <p align="center"><sub>Main Workspace & SQLite FTS5 Glossary Browser with #domain / @site filters and manual entry</sub></p>
    </td>
  </tr>
</table>

## Status

- **Specification Baseline**: [PROJECT-SPEC.md](PROJECT-SPEC.md) (v1.4, single source of truth)
- **Milestone Progress**: M0–M4 core features are implemented and verified with unit, contract, integration, and real Electron Playwright end-to-end tests (17 test files + 6 E2E suites).
- **Platform Verification**:
  - **macOS 14+ (Apple Silicon)**: Local production build, `arm64` packaging, and packaged native module + ONNX OCR smoke verification (`pnpm verify:packaged`) passed.
  - **Windows 10 22H2+ / Windows 11 (x64)**: Cross-platform implementation and GitHub Actions `build-win` packaging workflow ready; real-device M1-W and M5 sign-off pending.
- **License**: [MIT](LICENSE)

## Quick Start

### Requirements

- Node.js `>= 24.0.0`
- pnpm `12.23.0`

### Run Locally

```bash
git clone https://github.com/ShikaC/Glossae.git
cd Glossae
pnpm install
pnpm dev
```

After launch, open Settings to add an OpenAI-compatible or Anthropic model profile and API key.

## Engineering Commands

```bash
pnpm lint            # ESLint including core/contracts/renderer/preload boundary rules
pnpm format:check    # Prettier format verification
pnpm typecheck       # Strict TypeScript checks for node & web targets
pnpm test            # Vitest unit, contract, and integration test suites
pnpm build           # Production build via electron-vite (sourcemaps disabled)
pnpm test:e2e        # Real Electron Playwright end-to-end tests (M0–M4)
pnpm package:mac     # Build macOS arm64 dmg and zip packages
pnpm package:win     # Build Windows x64 NSIS installer and portable binary
pnpm verify:packaged # Verify native modules and ONNX OCR inside the packaged app
pnpm check:licenses  # Production dependency license allowlist check
```

## Architecture

Glossae follows a **modular monolith with main-process single authority**, enforced via static ESLint import boundaries:

```text
src/
├── core/        Pure TypeScript domain logic (context budget, segmentation, answer parser, Obsidian merge, review transitions)
├── contracts/   IPC channels, Zod schemas, error taxonomy, and Facade contracts
├── main/        Electron main-process services, window manager, native adapters (selection/capture/OCR/secrets/SQLite) & AI providers
├── preload/     Minimal sandboxed contextBridge preload layer
└── renderer/    React 19 multi-surface UI (workspace/settings, toolbar, result panel, search window, capture overlay, review, glossary)
```

## Permissions, Privacy & Known Constraints

- **macOS Permissions**:
  - **Accessibility**: Required for global selection listening.
  - **Screen Recording**: Required for L2 surrounding-context OCR and region screenshot capture.
  - **Automation (AppleEvents)**: Required for reading source app window metadata and returning to the source window.
- **Privacy Defaults**:
  - Screenshot images and full OCR text are processed in memory and discarded on session close; local conversation archiving stores text only by default (`saveCaptureImages: false`) with `0o600` file permissions and can be disabled or cleared in Settings.
  - Model and search API keys are encrypted via OS `safeStorage` and redacted from logs and non-settings renderer views.
- **Windows Known Constraint**: Windows code-signing certificates are currently unconfigured, so Microsoft Defender SmartScreen warnings may appear on installation or first launch prior to a signed public release.

## Development & Acceptance

- **macOS**: Local development, automated test suites, packaging verification, and macOS smoke testing; see [docs/verification/macos/README.md](docs/verification/macos/README.md).
- **Windows**: Real-device verification uses GitHub Actions `glossae-win-x64-<version>-<sha7>` artifacts; see [docs/verification/windows/README.md](docs/verification/windows/README.md).

## Documentation

- [Project specification](PROJECT-SPEC.md)
- [Changelog](CHANGELOG.md)
- [Contributing guide](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md)
- [macOS verification records](docs/verification/macos/README.md)
- [Windows verification records](docs/verification/windows/README.md)
- [Architecture decision: maintainable modular monolith](docs/decisions/0001-maintainable-architecture.md)
- [Specification decision: 1.4 conflict resolutions](docs/decisions/0002-specification-resolutions.md)

## License & Third-Party Notice

This project is licensed under the [MIT License](LICENSE).

Local OCR image preprocessing uses `sharp` with its dynamically linked prebuilt `@img/sharp-libvips-*` shared library (`LGPL-3.0-or-later`), distributed as a separate native library dynamically linked in compliance with LGPL-3.0 Section 4.
