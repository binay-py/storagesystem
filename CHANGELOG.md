# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project continues to use [AGPL-3.0](LICENSE).

## [Unreleased]

### Added

- Community health files: CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue templates, and PR template.
- Deployment verification checklist at `docs/deployment-verification.md`.
- Documentation index at `docs/README.md`.

### Changed

- README refined for accurate setup flow, trust boundaries, limits, troubleshooting, and docs links.
- `wrangler.toml.example` now uses safe placeholders and explicit setup-mode guidance.
- Launch kit updated with practical, verifiable launch guidance.

### Fixed

- Uploads retry failed pieces, honour Telegram's rate limits, and resume from the last stored piece instead of restarting.
- Finishing an upload now checks every byte is accounted for, pieces are hash-checked on arrival, and Telegram's stored size is compared with what was sent.
- A retried piece no longer leaves its earlier copy behind in Telegram; uploads abandoned for over a week are cleaned up.
- The screen stays on while uploading where the browser allows it, and the upload bar says to keep the page open.
- `.wrangler/` cache file is no longer tracked.
