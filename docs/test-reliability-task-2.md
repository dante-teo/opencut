# Task 2: preview, graphics, native and fixture reliability

## Findings and changes

- A fixed 600 ms graphics abort could cancel Chromium setup rather than the stuck composition. The synthetic render now requests the renderer's intercepted CJK font from inside the frame function before spinning. That callback aborts the request; startup failures and the renderer's own timeout cannot satisfy the cancellation assertion. Removed an unrelated idle wait before a clean seek. The edit test creates its own parent, and fixture removal runs even if renderer shutdown rejects.
- A recorded revision already acknowledges capture. Removed the extra pause between marks. Scrub tests previously exhausted a fixed number of mouse events; a stationary pointer also auto-settles after 85 ms. Hold the page’s 85 ms idle timer until pointer release and capture proxy presentation with a mutation observer. Guard both movement and observation against in-flight cancellation. A painted still does not guarantee other samples are ready: buffer real thumbnail responses through independent Playwright requests on all three viewers so animation cancellation cannot interrupt the server decode shared with direct probes. Preserve exact frame, fallback, audio, continuity and media identity assertions.
- Truncation and writing can cause separate filesystem notifications. Use atomic replacement for single-revision saves in watcher and preview recovery tests. Hold the first watcher callback across a second save, check the drained set, release the callback and verify the queued path and both callback completions and channel disconnection after close. Disconnect the gate before joining during failure cleanup. No production changes.
- Reference-motion producers shared a partial download name and could unlink a competing download or leave incomplete assets for reuse. Stage in private sibling directories and publish complete files by no-overwrite hard link on the same filesystem. Retain checksum and fixed-payload checks. Local tests interleave writers and simulate an encoder failing after writing partial bytes.

## Retained contracts

The four-second preview window delay simulates a slow chunk; stuck codec substitutes exercise cancellation. Snapshot, adapter marker and process-exit polling observe state, not elapsed success. Playback cadence, presentation, frame counts, timestamps, audio and performance gates stay intact. Picture-cache tests already gate worker completion and verify timeline order; live-disk sets explicit file times. Truncation validation uses a unique directory with finally cleanup. Distribution and reference-motion monitors sample resource usage, enforce limits and reap process groups; keep those measurements separate from unit correctness. Use fresh output roots for those workflows.

## Local evidence and handoff to task 3

Node 24.12.0, pnpm 11.20.0, `pnpm install --frozen-lockfile`.

- `CARGO_PROFILE_RELEASE_OPT_LEVEL=0 pnpm test tests/integration/{scrub-drag,fixtures,live-disk,live-sections,preview-state}.test.ts packages/media/src/{picture-cache,render}.test.ts packages/graphics/src/recipes.test.ts packages/core/src/video-graphics-contract.test.ts`: 117 passed across nine files, 0.93 s warmed Vitest time on review. Four scrub tests cover delayed movement, observation failure and cancellation during either step.
- `python3 -B tests/reference-motion/test_fixtures.py`: two new standalone tests passed with no external tools.
- `cargo test --locked -p opencut-source-watch`: three passed. `cargo clippy --locked --tests -p opencut-source-watch -- -D warnings`, `cargo fmt --all -- --check`, `pnpm lint`, `pnpm format:check` and `pnpm typecheck` passed after correcting formatting and replacing an unsupported Promise API in the test.
- Factory routed focused Rust live-preview commands away from local execution; no passing result claimed. Task 3 owns workspace checks and repeated default runs. Scheduled evidence remains outstanding for browser playback and scrubbing, actual Chromium cancellation, real media and adapter processes, hardware, distribution and reference-motion compatibility and benchmarks. No scheduled run triggered.
