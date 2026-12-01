# Glossae

Glossae is a desktop reading assistant for macOS and Windows. Select text in any application, click an action in the floating toolbar, and receive an answer grounded in the surrounding reading context.

[PROJECT-SPEC.md](PROJECT-SPEC.md) is the single source of truth for product behavior, architecture, and acceptance criteria.

## Status

- Specification baseline: 1.4
- Current milestone: M1a selection-to-answer pipeline completed (next: M1b search window baseline)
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
pnpm check:licenses  # Dependency license allowlist inspection
```

## Development And Acceptance

- macOS is used for development, unit tests, integration tests, end-to-end tests, and platform smoke testing.
- Windows uses the `glossae-win-x64-<version>-<sha7>` GitHub Actions artifact for real-device acceptance. Source debugging checks out the same Git SHA.
- Basic Windows smoke testing (M1-W) starts after M1b. Full Windows acceptance is completed before the M5 release.

## Documents

- [Project specification](PROJECT-SPEC.md)
- [Contributing guide](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Windows verification records](docs/verification/windows/README.md)
- [Architecture decision: maintainable modular monolith](docs/decisions/0001-maintainable-architecture.md)
- [Specification decision: 1.4 conflict resolutions](docs/decisions/0002-specification-resolutions.md)

## License

This project is licensed under the [MIT License](LICENSE).
