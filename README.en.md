# Glossae

**A local-first desktop reading assistant for macOS and Windows** — select text or press Select All in any app for context-grounded explanations, translations, structured summaries, and substantive text polishing, paired with offline local OCR, multilingual prompts, hybrid web verification, and curated glossary sync to SQLite & Obsidian.

[简体中文](README.md) | English

[![Version](https://img.shields.io/badge/Version-0.1.0--preview-2563eb.svg)](CHANGELOG.md)
[![Status](https://img.shields.io/badge/Status-Early%20Development%20%26%20Testing-f59e0b.svg)](#status)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg)](#status)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%2B%20React%20%2B%20TypeScript-61dafb.svg)](#architecture)

> [!WARNING]
> **Early Development & Testing Notice**: Glossae (`v0.1.0`) is currently in active early development and testing as a preview project and has yet to reach full production maturity. Features, UI layouts, configuration schemas, and cross-platform behavior may continue to evolve. Feedback and bug reports are very welcome—please back up important Obsidian vaults before enabling sync.

---

## Highlights

- **System-Wide Selection, Select-All Trigger & Multi-Layer Context**: Drag-select text in any browser, PDF reader, or editor—or press `Command+A` (`Ctrl+A` on Windows/Linux) with edit-safe debouncing—to trigger **Explain, Translate, Summarize, Summarize Full Document, Summarize Link, or Polish** from a floating toolbar. Context layers (selection, source app/window metadata, surrounding local OCR, readable page extraction, and overlapping long-document chunks) are budget-packed automatically, browser multi-paragraph selections recover original line breaks cleanly, and answers support one-click **Return to Source**.
- **Substantive Polishing & Conversational Follow-Ups**: Polish mode returns clean, naturally paragraphed drop-in text (preserving Markdown syntax and fenced code blocks when present), with an inline copy button beneath every reply and automatic `Polish-[Topic]` / `润色-[主要内容]` conversation titles. Follow-up questions and revision requests present brief reasoning and analysis first, then provide the updated version when requested.
- **Multilingual Answers & 8-Locale Prompt Localization**: Configure an independent **Answer Language** in Settings (`auto` following UI/system locale, 8 built-in locales—`zh-CN`, `zh-TW`, `en-US`, `ja-JP`, `ko-KR`, `fr-FR`, `de-DE`, `es-ES`—plus custom language codes), syncing full prompt constraints across all supported locales.
- **Multi-Display Screenshot & Offline Local OCR**: Capture across displays with `CommandOrControl+Shift+G` and run in-memory offline OCR via `@gutenye/ocr-node` (PaddleOCR + ONNX Runtime). Supports both direct vision models and editable OCR text channels with automatic fallback and zero capture image disk writes by default.
- **Isolated Floating Search Window**: Runs in a dedicated `persist:search` partition with customizable search engines, SSRF-guarded Mozilla Readability content extraction, and one-click "Explain Current Page".
- **BYOK Multi-Protocol AI & Hybrid Web Verification**: Streams from OpenAI-compatible and Anthropic Messages endpoints with `safeStorage`-encrypted API keys. Supports DuckDuckGo (keyless), SearXNG, Tavily, and Brave hybrid web search with collapsible reference sources.
- **Categorized Workspace & Local Glossary / Obsidian Sync**: Filter archived conversations in the workspace sidebar by **All / Explain / Summarize / Translate / Polish / Capture / Chat**. Glossary curation focuses exclusively on **Explain** terms, reviewing entries in a dedicated window before persisting strictly in `JSONL → Obsidian → SQLite FTS5` order, preserving existing Obsidian user frontmatter and content outside managed blocks while feeding approved personal terms back into future explanations.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/en/result-panel.png" alt="Glossae Explain Result Panel" />
      <p align="center"><sub>Explain: context-grounded streaming definition, evidence quote, one-click copy & follow-up chat</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/en/summarize-panel.png" alt="Glossae Summarize Full Document Panel" />
      <p align="center"><sub>Summarize Full Document: attachment card preview, paragraphed summary & structured section takeaways</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/en/polish-panel.png" alt="Glossae Polish and Follow-up Panel" />
      <p align="center"><sub>Polish & Follow-up: naturally paragraphed drop-in text, with reasoning shown before revised drafts on follow-ups</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/en/search-window.png" alt="Glossae Isolated Floating Search Window" />
      <p align="center"><sub>Isolated Search Window: search AI news in a separate session, extract readable Markdown text & explain page</sub></p>
    </td>
  </tr>
  <tr>
    <td width="40%" valign="top">
      <img src="docs/assets/en/review-window.png" alt="Glossae Term Review Window" />
      <p align="center"><sub>Review Window: domain & site tags, duplicate merge controls & approval workflow</sub></p>
    </td>
    <td width="60%" valign="top">
      <img src="docs/assets/en/workspace-knowledge.png" alt="Glossae Workspace & Local Glossary" />
      <p align="center"><sub>Categorized Workspace & SQLite FTS5 Glossary Browser with action filters and #domain / @site search</sub></p>
    </td>
  </tr>
</table>

## Status

- **Project Maturity**: **Early Development & Testing** — `v0.1.0` is an initial preview release under active iteration; edge cases, UX polish, and long-term stability are still being refined.
- **Current Version**: `0.1.0` (see [CHANGELOG.md](CHANGELOG.md))
- **Specification Baseline**: [PROJECT-SPEC.md](PROJECT-SPEC.md) (product & architecture baseline)
- **Verification Coverage**: Core workflows are verified with unit, contract, integration, and real Electron Playwright end-to-end tests.
- **Platform Verification**:
  - **macOS 14+ (Apple Silicon)**: Local production build, `arm64` packaging, and packaged native module + ONNX OCR smoke verification (`pnpm verify:packaged`) passed.
  - **Windows 10 22H2+ / Windows 11 (x64)**: Cross-platform implementation and GitHub Actions `build-win` packaging workflow ready; full real-device smoke sign-off pending.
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

After launch, open Settings to add an OpenAI-compatible or Anthropic model profile, API key, and your preferred UI & answer languages.

## Engineering Commands

```bash
pnpm lint            # ESLint including core/contracts/renderer/preload boundary rules
pnpm format:check    # Prettier format verification
pnpm typecheck       # Strict TypeScript checks for node & web targets
pnpm test            # Vitest unit, contract, and integration test suites
pnpm build           # Production build via electron-vite (sourcemaps disabled)
pnpm test:e2e        # Real Electron Playwright end-to-end tests
pnpm package:mac     # Build macOS arm64 dmg and zip packages
pnpm package:win     # Build Windows x64 NSIS installer and portable binary
pnpm verify:packaged # Verify native modules and ONNX OCR inside the packaged app
pnpm check:licenses  # Production dependency license allowlist check
```

## Architecture

Glossae follows a **modular monolith with main-process single authority**, enforced via static ESLint import boundaries:

```text
src/
├── core/        Pure TypeScript domain logic (context budget, multilingual prompts, segmentation, answer parser, Obsidian merge, review transitions)
├── contracts/   IPC channels, Zod schemas, error taxonomy, and Facade contracts
├── main/        Electron main-process services, window manager, native adapters (selection/select-all/capture/OCR/secrets/SQLite) & AI providers
├── preload/     Minimal sandboxed contextBridge preload layer
└── renderer/    React 19 multi-surface UI (workspace/settings, toolbar, result panel, search window, capture overlay, review, glossary)
```

## Permissions, Privacy & Known Constraints

- **macOS Permissions**:
  - **Accessibility**: Required for global selection listening, Select-All trigger, and multi-paragraph structure recovery.
  - **Screen Recording**: Required for surrounding-context OCR and region screenshot capture.
  - **Automation (AppleEvents)**: Required for reading source app window metadata and returning to the source window.
- **Privacy Defaults**:
  - Screenshot images and full OCR text are processed in memory and discarded on session close; local conversation archiving stores text only by default (`saveCaptureImages: false`) with `0o600` file permissions and can be disabled or cleared in Settings.
  - Model and search API keys are encrypted via OS `safeStorage` and redacted from logs and non-settings renderer views.
  - Privacy-excluded apps are enforced at the native selection hook layer with fail-closed protection against simulated copy.
- **Windows Known Constraint**: Windows code-signing certificates are currently unconfigured, so Microsoft Defender SmartScreen warnings may appear on installation or first launch prior to a signed public release.

## Development & Acceptance

- Packaging and macOS/Windows smoke verification checklists are maintained in [docs/verification.md](docs/verification.md).

## Documentation

- [Project specification](PROJECT-SPEC.md)
- [Changelog](CHANGELOG.md)
- [Contributing guide](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md)
- [Architecture decision: maintainable modular monolith](docs/decisions/0001-maintainable-architecture.md)
- [Specification decision: core state & boundary resolutions](docs/decisions/0002-specification-resolutions.md)

## License & Third-Party Notice

This project is licensed under the [MIT License](LICENSE).

Local OCR image preprocessing uses `sharp` with its dynamically linked prebuilt `@img/sharp-libvips-*` shared library (`LGPL-3.0-or-later`), distributed as a separate native library dynamically linked in compliance with LGPL-3.0 Section 4.
