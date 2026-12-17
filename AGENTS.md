# Repository instructions

Ask before installing optional media tools. Obtain approval before modifying or overwriting user media. Keep fixture inputs synthetic. Prefer a maintained library when it fits the dependency and deployment constraints. Keep UI copy only where it resolves ambiguity.

OpenCut is agent-native and CLI-first. Keep authoring, editing, rendering and verification available to agents through the CLI and declarative `.video.ts` definitions. Live Preview is a read-only review surface for the person guiding the agent. Playback, navigation, selection and copying feedback context belong there. Keep project changes and source file access out of the browser.

Use `pnpm test` for routine unit and internal integration checks. Keep external software and end-to-end tests in the daily CI suites. For focused debugging after a build, run `pnpm exec vitest run --mode e2e <file>` or `node --import tsx --test <file.native.spec.ts>`. See [test commands](docs/INSTALL.md#running-tests).

Keep local tests on source aliases with an empty worker PATH and kernel-only preparation. Use the pinned Node and pnpm versions and frozen lockfile. Synchronize on observable state or explicit gates, fake timer logic and use bounded diagnostic timeouts only as hang guards. Never retry away failures. Isolate temporary roots, ports and caches, restore globals and drain owned children in cleanup. Bound expensive file concurrency, not the interleavings a test must verify. Keep benchmarks separate and preserve contractual limits. Follow the [testing conventions](docs/INSTALL.md#testing-conventions) when adding coverage.
