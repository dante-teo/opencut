# Repository instructions

Ask before installing optional media tools. Obtain approval before modifying or overwriting user media. Keep fixture inputs synthetic. Prefer a maintained library when it fits the dependency and deployment constraints. Keep UI copy only where it resolves ambiguity.

OpenCut is agent-native and CLI-first. Keep authoring, editing, rendering and verification available to agents through the CLI and declarative `.video.ts` definitions. Live Preview is a read-only review surface for the person guiding the agent. Playback, navigation, selection and copying feedback context belong there. Keep project changes and source file access out of the browser.

Use `pnpm test` for routine unit and internal integration checks. Keep external software and end-to-end tests in the daily CI suites. For focused debugging after a build, run `pnpm exec vitest run --mode e2e <file>` or `node --import tsx --test <file.native.spec.ts>`. See [test commands](docs/INSTALL.md#running-tests).
