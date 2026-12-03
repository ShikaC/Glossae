# Glossae

Glossae is a desktop reading assistant for macOS and Windows. Select text or capture a region in any application, trigger an action from the floating toolbar, receive a context-grounded streaming answer beside your reading position, and curate reviewed terms into your local glossary and Obsidian vault.

[PROJECT-SPEC.md](PROJECT-SPEC.md) is the single source of truth for product behavior, architecture, and acceptance criteria.

## Status

- Specification baseline: 1.4
- Current milestone: M0–M4 core features (selection pipeline, floating search window, screenshot capture & local OCR, L0–L4 context/page fetch/long-document segmentation/hybrid web search, workspace archive, and local glossary + Obsidian sync) are implemented and covered by automated tests; M5 macOS arm64 packaging & packaged native/OCR binary smoke verification passed; Windows real-device M1-W and M5 acceptance remain pending until a Windows test machine is verified.
- Platforms: macOS 14+ (Apple Silicon), Windows 10 22H2+ / Windows 11 (x64)
- License: MIT

## Quick Start

Requirements: Node.js 24+ and pnpm 12.23.0.

```bash
pnpm install
pnpm dev
```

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

## Platform Permissions & Known Constraints

- **macOS**: Accessibility permission is required for global selection listening; Screen Recording permission is required for L2 surrounding-context OCR and screenshot capture; Automation (AppleEvents) permission is required for reading source window metadata and returning to the source window.
- **Windows (Known Constraint)**: Windows code-signing certificates are currently unconfigured, so Microsoft Defender SmartScreen warnings may appear on installation or first launch prior to a signed public release.
- **Privacy Defaults**: Screenshots are processed in memory without writing capture images to disk by default; local session text archiving is enabled by default and can be disabled or cleared in Settings at any time.

## Development And Acceptance

- macOS is used for development, unit/integration/E2E tests, packaging verification, and macOS smoke testing; see [macOS verification records](docs/verification/macos/README.md).
- Windows uses the `glossae-win-x64-<version>-<sha7>` GitHub Actions artifact for real-device acceptance (checkout the same Git SHA for source debugging); see [Windows verification records](docs/verification/windows/README.md).

## Documents

- [Project specification](PROJECT-SPEC.md)
- [Contributing guide](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [macOS verification records](docs/verification/macos/README.md)
- [Windows verification records](docs/verification/windows/README.md)
- [Architecture decision: maintainable modular monolith](docs/decisions/0001-maintainable-architecture.md)
- [Specification decision: 1.4 conflict resolutions](docs/decisions/0002-specification-resolutions.md)

## License & Third-Party Notice

This project is licensed under the [MIT License](LICENSE).

Local OCR image preprocessing uses `sharp` with its dynamically linked prebuilt `@img/sharp-libvips-*` shared library (`LGPL-3.0-or-later`), distributed as a separate native library dynamically linked in compliance with LGPL-3.0 Section 4.
