# Glossae

Glossae is a desktop reading assistant for macOS and Windows. Select text in any application, click an action in the floating toolbar, and receive an answer grounded in the surrounding reading context.

This repository is in the pre-implementation stage. [PROJECT-SPEC.md](PROJECT-SPEC.md) is the single source of truth for product behavior, architecture, and acceptance criteria.

## Status

- Specification baseline: 1.4
- Phase: M0 has not started
- Platforms: macOS 14+ (Apple Silicon), Windows 10 22H2+ / Windows 11 (x64)
- License: MIT

## Development And Acceptance

- macOS is used for development, unit tests, integration tests, end-to-end tests, and platform smoke testing.
- Windows uses the `glossae-win-x64-<version>-<sha7>` GitHub Actions artifact for real-device acceptance. Source debugging checks out the same Git SHA.
- Basic Windows smoke testing (M1-W) starts after M1b. Full Windows acceptance is completed before the M5 release.
- Installation, screenshots, quick start, and engineering commands will be added to this file and [CONTRIBUTING.md](CONTRIBUTING.md) when M0 starts.

## Documents

- [Project specification](PROJECT-SPEC.md)
- [Contributing guide](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Windows verification records](docs/verification/windows/README.md)
- [Architecture decision: maintainable modular monolith](docs/decisions/0001-maintainable-architecture.md)
- [Specification decision: 1.4 conflict resolutions](docs/decisions/0002-specification-resolutions.md)

## License

This project is licensed under the [MIT License](LICENSE).
