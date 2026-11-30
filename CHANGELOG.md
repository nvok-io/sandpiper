# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## [1.2.0](https://github.com/nvok-io/sandpiper/compare/v1.1.10...v1.2.0) (2026-11-30)

### Bug Fixes

* pass Payload arguments to a pnpm script without a literal -- ([ba80519](https://github.com/nvok-io/sandpiper/commit/ba80519fed7a23ea3915993bbd3c4e60475afacb))

## [1.1.10](https://github.com/nvok-io/sandpiper/compare/v1.1.9...v1.1.10) (2026-11-30)

### Bug Fixes

* resolve the project root before schema containment checks ([26a7cbb](https://github.com/nvok-io/sandpiper/commit/26a7cbb485c977e6b9ef2527d42c9425c08b6bea))

## [1.1.9](https://github.com/nvok-io/sandpiper/compare/v1.1.8...v1.1.9) (2026-11-28)

### Bug Fixes

* hide database hosts and stop status from applying ([eb38cc1](https://github.com/nvok-io/sandpiper/commit/eb38cc124fa75b84ff15c75ac71aa72ab73a4e0d))
* treat payload migrate with flag values as apply ([0dd29f8](https://github.com/nvok-io/sandpiper/commit/0dd29f8b112a3a6eb9239b119d68f86916f03860))

## [1.1.8](https://github.com/nvok-io/sandpiper/compare/v1.1.7...v1.1.8) (2026-11-28)

### Bug Fixes

* keep resolved database URLs off the terminal ([8edc594](https://github.com/nvok-io/sandpiper/commit/8edc594db50b390e96cb2d64ae9443ddaf4f5eeb))
* record (not shown) in the apply log ([449710b](https://github.com/nvok-io/sandpiper/commit/449710b1931789e15e7d8fd836b27e44c6c8c912))

## [1.1.7](https://github.com/nvok-io/sandpiper/compare/v1.1.6...v1.1.7) (2026-11-28)

## [1.1.6](https://github.com/nvok-io/sandpiper/compare/v1.1.5...v1.1.6) (2026-11-28)

## [1.1.5](https://github.com/nvok-io/sandpiper/compare/v1.1.4...v1.1.5) (2026-11-28)

## [1.1.4](https://github.com/nvok-io/sandpiper/compare/v1.1.3...v1.1.4) (2026-11-28)

### Bug Fixes

* fetch full history for the Codecov patch diff ([48d6b63](https://github.com/nvok-io/sandpiper/commit/48d6b635c49fba4d65e7be761ff7d5d1893caec5))

## [1.1.3](https://github.com/nvok-io/sandpiper/compare/v1.1.2...v1.1.3) (2026-11-28)

### Bug Fixes

* restore npm trusted publishing ([9513de6](https://github.com/nvok-io/sandpiper/commit/9513de6e8a2f1d786829ad77d4711b99ca9fd0f8))

## [1.1.2](https://github.com/nvok-io/sandpiper/compare/v1.1.1...v1.1.2) (2026-11-27)

## [1.1.1](https://github.com/nvok-io/sandpiper/compare/v1.1.0...v1.1.1) (2026-11-27)

### Bug Fixes

* added environment declaration to release action ([44e6faa](https://github.com/nvok-io/sandpiper/commit/44e6faa165bd337590a4fbb01c5781fb8ddb4691))

## 1.1.0 (2026-11-27)

### Features

* add minimal CLI entry point ([110b9bd](https://github.com/nvok-io/sandpiper/commit/110b9bd29bc41a80523a2c72bf94e683975bd9dc))
* build and spawn migration commands ([785a832](https://github.com/nvok-io/sandpiper/commit/785a8320f7bd497092934fca7fbac3b131df2529))
* detect the target project's tool and package manager ([9b5da44](https://github.com/nvok-io/sandpiper/commit/9b5da449804f6082719993aacf9ca56a6162be9b))
* expand migrate with generate, review, and safety checks ([574aaea](https://github.com/nvok-io/sandpiper/commit/574aaead37f90b0d30e7f2f5f2350f1fca46af19))
* initial commit ([316b13c](https://github.com/nvok-io/sandpiper/commit/316b13c1044df63f19589e0d098fb0ceded5e09a))
* publish @nvok/sandpiper from version tags ([95fdebc](https://github.com/nvok-io/sandpiper/commit/95fdebc19c73c089e48cf2d0a5ebd2cca61333bf))
* resolve staging and production database URLs ([9dfbb82](https://github.com/nvok-io/sandpiper/commit/9dfbb82412c563dd59c469b13f347db46d700dc3))
* run database migrations against staging or production ([6e37324](https://github.com/nvok-io/sandpiper/commit/6e3732424721b24b5043d3eddd373f6e3e68e4ca))

### Bug Fixes

* do not wrap Payload's default command in varlock ([9902271](https://github.com/nvok-io/sandpiper/commit/9902271a3f2e3742b0a92606b58458205ac043e2))
* ignore the generated changelog in format check ([88a3fa3](https://github.com/nvok-io/sandpiper/commit/88a3fa30d72ed3e6768fd385e00f52251bc49aa0))
* keep an earlier env URL when a later file is quoted empty ([74e7f5a](https://github.com/nvok-io/sandpiper/commit/74e7f5a4eba949f5b2ab389853bfa311a4ec0b4c))
* keep generate recoverable when the index is dirty ([29134c1](https://github.com/nvok-io/sandpiper/commit/29134c17fcbb033293dd415faead0d8efbf37b7e))
* made warning text yellow ([91ad952](https://github.com/nvok-io/sandpiper/commit/91ad9520f5cd80d6473a4586707298b69bc4185e))
* parse migration status from stdout only ([2331e65](https://github.com/nvok-io/sandpiper/commit/2331e652349b3ed43f8c9a76b262a736b9740ec9))
* removed bin from gitignore ([a00d4dc](https://github.com/nvok-io/sandpiper/commit/a00d4dc807fba0174c1ec3d6daa6fa785b613eb6))
* resolve blank schema URLs from env files after the target is chosen ([00df0ab](https://github.com/nvok-io/sandpiper/commit/00df0ab3aac37ece35279fef6ebb913d2f0f255e))
* stop echoing the migration command ([88c9645](https://github.com/nvok-io/sandpiper/commit/88c9645a71a769d1ace6aa8b5e4faec30351ae8e))
* use NPM_TOKEN for the first npm publish ([ba580ad](https://github.com/nvok-io/sandpiper/commit/ba580ad489afe71a7b53cc99f9c5c8e9de49add7))
