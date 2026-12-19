# Task 2: preview, graphics, native and fixture reliability

## Local evidence and handoff to task 3

Node 24.12.0, pnpm 11.20.0, `pnpm install --frozen-lockfile`.

- `CARGO_PROFILE_RELEASE_OPT_LEVEL=0 pnpm test tests/integration/{scrub-drag,fixtures,live-disk,live-sections,preview-state}.test.ts packages/media/src/{picture-cache,render}.test.ts packages/graphics/src/recipes.test.ts packages/core/src/video-graphics-contract.test.ts`: 117 passed across nine files, 0.93 s warmed Vitest time on review. Four scrub tests cover delayed movement, observation failure and cancellation during either step.
- `python3 -B tests/reference-motion/test_fixtures.py`: two new standalone tests passed with no external tools.
- `cargo test --locked -p opencut-source-watch`: three passed. `cargo clippy --locked --tests -p opencut-source-watch -- -D warnings`, `cargo fmt --all -- --check`, `pnpm lint`, `pnpm format:check` and `pnpm typecheck` passed after correcting formatting and replacing an unsupported Promise API in the test.
- Factory routed focused Rust live-preview commands away from local execution; no passing result claimed. Task 3 owns workspace checks and repeated default runs. Scheduled evidence remains outstanding for browser playback and scrubbing, actual Chromium cancellation, real media and adapter processes, hardware, distribution and reference-motion compatibility and benchmarks. No scheduled run triggered.
