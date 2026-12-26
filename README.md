## Desktop environment test cases · December 26, 2026

The selected test exercises how the desktop environment handles account mode, optional previews and ordinary-user room opt-in. The sample user directories, service endpoints and broker identifiers are test fixtures. Other desktop services, Node.js and the test runner must be supplied separately.

The [selected files](SOURCE_ADDENDUM_ALPHA111_SELECTION.json) match canonical commit `82707279a27d0799457b2fe00437257eb2a2e40d`. Other files keep their earlier revisions. This is a partial source preview. It cannot build the full product or establish which installer or service is live.

## Stellar panel sample tests · December 24, 2026

The [selected files](SOURCE_ADDENDUM_20261224.json) match canonical commit `5ed5386c7df2afde78fed6774aa6d07bdb6b5094`. All other files retain their earlier revisions. This partial source preview omits parts of the application, runtime dependencies and media. It does not establish release approval, hardware safety or live service access.

## Alpha85 release-check correction

The [selected correction](SOURCE_ADDENDUM_ALPHA85_RELEASE_CHECK.json) pins the updated packaged-launch check to canonical commit `a104f8d70299369d331dc20d4af2110ba26590bb`. It accounts for the existing local-music broker while retaining exact listener-count enforcement. Other selected files remain at the frozen inventory below; public installer and live-game acceptance are separate.

## Consolidated .83 source checkpoint

The [frozen selected-source inventory](SOURCE_FREEZE_DESKTOP_ALPHA83.json) pins 724 selected paths to canonical commit `7e5414c4b2eaac794f8cb0a46bfa53570631c68a`, with exact export hashes and any declared transformations or exceptions. Earlier candidate notes below are historical preparation evidence. Existing omitted-dependency and license notices remain in force. This source-only checkpoint does not establish signed-desktop, website, scientific or live-game acceptance.

> A [post-R384 callback reporting follow-up](SOURCE_ADDENDUM_ROOM_CALLBACK_DETAIL_CANDIDATE.json) is included in this unpublished source proposal. It has local test evidence but is not installed in R384.

> Private working-copy proposal — not published. The [R384 source addendum](SOURCE_ADDENDUM_CONSOLIDATED_R384_CANDIDATE.json) records 35 reviewed selected-file changes and exact source/export hashes. Dependency and disclosure review, source freeze, coordinated publication and signed installed acceptance remain pending. This source-only preview is not a complete build of the private application. The original snapshot description below governs unlisted files.

# CasimirBot top-level test source preview

This MIT-licensed, source-only preview contains **724 selected test source files** from the CasimirBot top-level `tests/` directory. [`SOURCE_SELECTION.json`](SOURCE_SELECTION.json) pins each path, byte count, SHA-256, and source Git blob. One test was changed to generate a one-pixel image fixture rather than embed an image of undocumented origin. The preview has a fresh Git history that excludes the former embedded image.

This is **not a standalone runnable test suite**. Tests import separately published or private CasimirBot modules, external packages, and research inputs not included here. Five C# probes have not been compiled in this snapshot. No full-suite pass, live account acceptance, certified proof, physical viability, or supported deployment is claimed.

A synthetic Google-style `Fixture` key and other test identifiers remain in the selected source. They were reviewed as fixture data, not live credentials. A bounded Gitleaks check is documented in the private source review; scanner heuristics are not a guarantee about every value.

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for dependency and fixture boundaries. The historical platform repository, credentials, built artifacts, external datasets, and separately licensed assets are outside this source preview.


## Consolidated candidate dependency boundaries

The [current dependency disclosure](DEPENDENCY_BOUNDARIES_CURRENT_CANDIDATE.json) names 17 omitted dependencies referenced by this selected preview. These code, documentation and evidence dependencies are not supplied by this repository; their call sites and tests do not make it a standalone build. This disclosure preserves the existing selected-source boundary and does not remove those capabilities from the separate consolidated desktop/domain candidate. Private package receipts, live account/room authority, research evidence, and public release acceptance remain separate checks. This candidate is not published.
