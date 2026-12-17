# Install OpenCut

## Homebrew

OpenCut runs on Apple Silicon with macOS 15 or later. The Homebrew formula
installs Node.js 24 and FFmpeg as dependencies. The release bundles the
Rust media engine, Node addon, and browser Live Preview. Cargo is a build-time
dependency.

```sh
brew install dante-teo/tap/opencut
opencut doctor --json --compact
```

Use `brew upgrade dante-teo/tap/opencut` to upgrade and
`brew uninstall dante-teo/tap/opencut` to uninstall. The
[doctor report](CLI.md#check-the-installation) describes hardware, media
tools, graphics, and optional AI models.

If you have an older OpenCut installation, run `type -a opencut` to see which
copy your shell runs first. You can call the Homebrew copy directly with
`"$(brew --prefix opencut)/bin/opencut"`.

Run the CLI from any directory. A trusted `.video.ts` definition can import
`@opencut/sdk` and use relative imports such as `./scenes.ts`. OpenCut
resolves `@opencut/sdk` to its bundled copy when the project has no local SDK.
Third-party imports resolve from the definition's project.

The installed guides and examples are under `$(brew --prefix opencut)/libexec`.
To try the bundled example, run
these commands in your project directory.

```sh
cp -n "$(brew --prefix opencut)/libexec/examples/video/opening-card.video.ts" .
opencut preview frame opening-card.video.ts --frame 0 -o preview.png
opencut render opening-card.video.ts -o final.mp4
```

## Install the agent skill in a project

The [public video editing skill](../skills/video-editor/SKILL.md) is the source
of the bundled instructions. An agent can read the entry point from any
directory and load just the guide it needs. These commands work offline.

```sh
opencut skills show
opencut skills show --reference references/editing.md
opencut skills show --reference references/audio.md
opencut skills show --reference references/motion.md
opencut skills show --reference references/review.md
```

Use [editing](EDITING.md) when choosing footage, [audio](AUDIO_MIX.md)
when mixing tracks and [review](REVIEW.md) when checking a render. For animation, start with [motion direction](MOTION.md).
Load `references/recipes.md` for editable examples or `references/graphics.md`
for renderer requirements and supported APIs. For full command syntax, request
`references/cli.md`.

Run this from the project directory you want to use with Codex or another
agent that discovers project skills in `.agents/skills`.

```sh
opencut skills install
```

OpenCut creates `.agents/skills/video-editor/SKILL.md` for agent discovery
in the current project. Installation works offline. The guides stay with
the CLI. After upgrading, use `opencut skills show` to compare the current
entry point with any locally customized copy.

Running the command again succeeds when the installed entry point matches.
If it differs, move the existing skill folder aside and rerun the command. Use `opencut skills install --json` to get the absolute
`path` and a `status` of `installed` or `already-installed`.

## Move from OpenCut Review

OpenCut Review, the Electron preview app, has been retired. To open an existing
project in the browser and see updates as you edit, run:

```sh
opencut preview edit.video.ts --watch --ui
```

See [Live Preview controls and options](CLI.md#live-preview). Use
`opencut preview edit.video.ts --watch` to print MP4 paths as the project
changes. For a preview file you can keep or share, use
[a clip preview](VIDEO_DEFINITIONS.md#inspect-preview-and-render).

## Use the bundled SDK from a Node project

For editor type checking or scripts run directly with Node, link the SDK
from the Homebrew install into your project. Import `@opencut/sdk` and use
Node.js 24.12 or later within the 24.x series. For standalone scripts that
render media, keep Homebrew's `ffmpeg` and `ffprobe` on `PATH`.

```sh
mkdir -p node_modules/@opencut
ln -s "$(brew --prefix opencut)/libexec/node_modules/@opencut/sdk" node_modules/@opencut/sdk
```

To check a definition in an ES module project (`"type": "module"` in
`package.json`), run the bundled TypeScript compiler from the project directory.
Replace `edit.video.ts` with your definition. This also checks the SDK declarations.

```sh
node "$(brew --prefix opencut)/libexec/node_modules/typescript/lib/tsc.js" \
  --ignoreConfig --noEmit --module NodeNext --strict --skipLibCheck false \
  --allowImportingTsExtensions edit.video.ts
```

For type checking `@opencut/graphics` imports, link the bundled graphics
package from the same install.

```sh
ln -s "$(brew --prefix opencut)/libexec/node_modules/@opencut/graphics" node_modules/@opencut/graphics
```

See the [TypeScript SDK guide](SDK.md) for examples.

## Optional React graphics

OpenCut uses the pinned Chromium Headless Shell to render React graphics. Follow the [graphics browser setup](GRAPHICS.md#install-the-optional-react-browser)
on each machine that renders a React composition. Static SVG renders
without a browser.

## Optional AI

`opencut doctor --json` reports native worker versions, hardware, VideoToolbox configurations and model status for sample input sizes. Apple manages those models with macOS. Offline interpolation needs macOS 15.4 or later. VideoToolbox requires macOS 26 or later for low-latency interpolation, super-resolution and denoising. Hardware, input format, dimensions and model readiness also affect support. Selecting an unavailable recipe fails with a diagnostic.

### SwiftVR

SwiftVR is optional. OpenCut can select it for an authored `superResolution`
step on an Apple Silicon Mac with at least 24 GiB of unified memory. The
first setup needs [uv](https://docs.astral.sh/uv/) and about 20 GB for the
[model weights](https://huggingface.co/H-oliday/SwiftVR), plus space for
Python dependencies. Review the model license before deployment.

OpenCut uses the streaming API from [MLX-Gen](https://github.com/lpalbou/mlx-gen)
0.41.1. Keep the environment path, version and checkpoint revision below.
If the environment already exists, skip the `uv venv` line.

```sh
env_dir="$HOME/.local/share/opencut-swiftvr"
uv venv --python 3.12 "$env_dir"
uv pip install --python "$env_dir/bin/python" mlx-gen==0.41.1
"$env_dir/bin/python" - <<'PYTHON'
from pathlib import Path
from huggingface_hub import snapshot_download

snapshot_download(
    "H-oliday/SwiftVR",
    revision="a0b09461bd89847712dd91dbb4c63541b4693936",
    cache_dir=Path.home() / ".cache/huggingface/hub",
    allow_patterns=["*.safetensors", "*.json"],
)
PYTHON
```

Verify the installation in the same account that will render the video.

```sh
"$HOME/.local/share/opencut-swiftvr/bin/python" -I -B -c 'from importlib.metadata import version; print(version("mlx-gen"))'
opencut system inspect --json
```

Expect `0.41.1` and `rendering.superResolutionProcessors.quality` set to
`swiftvr`. If it says `video-super-resolution`, check the hardware, the
Python path and version, and the downloaded snapshot. Reinstall the pinned
package in the existing environment if the version differs. A build with
SwiftVR support includes the Python worker. The probe checks files and
package metadata. Render a short [test clip](VIDEO_DEFINITIONS.md#ai-enhancement)
to verify that the model loads and processes frames.

Rendering runs offline. Only one SwiftVR job at a time can load the model
in this environment. Allow memory for MLX GPU allocations beyond the native
process memory budget.

### Dialogue separation

For dialogue separation, install ELUATE 0.0.3 in a Python 3.10–3.12 virtual environment using its [upstream installation instructions](https://pypi.org/project/eluate/0.0.3/). Set `OPENCUT_DIALOGUE_PYTHON` to that environment's Python executable. Model installation explicitly downloads the multilingual Bandit v2 checkpoint (about 447 MB), verifies SHA-256 and then makes it available to ELUATE. The [checkpoint from the authors](https://zenodo.org/records/12701995) is licensed CC BY-SA 4.0. The commands use ELUATE's shared multilingual checkpoint path, so removal also affects other ELUATE installations that use that file.

```sh
opencut models install bandit-v2
opencut models inspect --json
opencut models remove bandit-v2
```

The Python runtime, model and user caches are managed separately from Homebrew upgrades and uninstallations.

For local transcription and corrected-text alignment, configure a Python
environment and Qwen model directories. Check `ai.transcription` in
`opencut doctor --json` for readiness.
[Local transcription setup](CLI.md#local-transcription-and-corrected-timing)

## Running tests

After `pnpm install`, run `pnpm test` from the repository root. It checks
the TypeScript sources and builds only the Rust kernel addon. The first run
can take longer while Cargo compiles dependencies. No full CLI build,
Docker, FFmpeg, browser or generated media is required.

| What you changed                             | Focused check                                   |
| -------------------------------------------- | ----------------------------------------------- |
| Timing or other TypeScript logic             | `pnpm test packages/core/src/time.test.ts`      |
| Rust kernels                                 | `cargo test --locked -p opencut-kernels`        |
| Types across packages, CLI, preview or tools | `pnpm typecheck`                                |
| Built CLI or SDK workflows                   | `pnpm test:e2e`                                 |
| Media encoding or decoding                   | `pnpm fixtures:generate` then `pnpm test:media` |
| Browser playback                             | `pnpm build` then `pnpm test:live-preview`      |

The last three suites run daily on macOS. Run them locally when investigating
a specific failure. The end-to-end suite uses Git, FFmpeg and ffprobe.
Live Preview uses Playwright's Chromium by default. Set
`OPENCUT_LIVE_BROWSER_PATH` to use an existing browser executable.

### Testing conventions

- Use Node from `.node-version`, pnpm from `packageManager` and `pnpm install --frozen-lockfile`. Run from the checkout root. `pnpm test` uses source aliases and an empty worker PATH. Put unit and internal integration cases in `*.test.ts` under packages or tests. Substitute external boundaries and assert arguments, results and failure paths.
- Await a specific event, revision or completed write. Register listeners before triggering work. For cancellation and races, hold work behind explicit gates and test delayed completion. Advance fake clocks for timer logic. Poll only observable state with a finite deadline and report the last state and child diagnostics on timeout. No sleep-based readiness, retries or blanket timeout increases.
- Use private temporary roots, cache locations and OS-assigned ports. Create parents, respect no-overwrite contracts and remove only owned files. In teardown release gates, close servers, await child closure, restore environment, mocks and clocks, and clean up even after failures. Do not rely on file order or another test’s artifacts.
- Vitest caps source workers at six and built workflows at two, without exceeding the run-mode default of available CPUs minus one (minimum one). Compare `pnpm test --maxWorkers=1` with `pnpm test` to diagnose contention. Keep concurrency inside race tests intact. Measure benchmarks separately from functional checks; retain explicit latency, memory and throughput contracts.
- Leave external compatibility (`*.e2e.test.ts`), real media, browser and exhaustive runs to scheduled CI. Standalone `test:media` covers every integration native spec with at most two file workers. Daily CI instead runs the remainder with the same CPU-aware cap, then serial conformance in a private fixture root. Register measurement specs once in `scripts/conformance-files.ts`; do not also add a daily standalone run.

### Run one integration test

For built CLI or media tests, run `pnpm build` after changing the source.
`pnpm typecheck` emits declarations but does not refresh the executable.
With a current build, choose the command for the file you want to check.

```sh
# Built CLI, using Vitest
pnpm exec vitest run --mode e2e tests/integration/cli.e2e.test.ts

# Real media, using Node's test runner and synthetic fixtures
pnpm fixtures:generate
node --import tsx --test tests/integration/media-engine.native.spec.ts
```

### Choose where to add a test

- Use `*.test.ts` for unit and internal integration tests. Test workers
  have an empty `PATH`. Mock external tools and network calls. For example,
  check subtitle timing here and verify encoded frames in a media test.
- Use `*.e2e.test.ts` for Vitest cases that launch the built CLI, exercise
  SDK workers or call external software. Keep pure assertions in the fast
  suite when they can run independently.
- Use `tests/integration/*.native.spec.ts` for Node media tests. Use
  synthetic inputs. The daily workflow runs each file once. Files listed
  in `scripts/conformance-files.ts` run with isolated fixtures and produce
  a conformance report. The remaining files run in the regular media step.

`pnpm test:media` includes all native integration files. Running
`pnpm test:conformance` or `pnpm test:consistency` afterward repeats a subset.
Use those commands separately when you need the report or a focused rerun.

## Release builds

Build on Apple Silicon with the Node and pnpm versions pinned in the
repository, Rust and Cargo 1.85 or later, and Xcode with the macOS 26 SDK.
Only the build machine needs Rust, Cargo and Xcode. The release workflow
uses the frozen pnpm lockfile and defaults to macOS 26 with Xcode 26.6.
If the macOS 26 runner is unavailable, select `macos-15` when dispatching
the workflow. This Apple Silicon image builds against the macOS 26 SDK
using Xcode 26.3. VideoToolbox cases that require a newer runtime are
reported as skipped. A tag run or a publication request requires a tag
matching the workspace version.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm release:pack
(cd dist/release && shasum -a 256 -c SHA256SUMS)
```

Use a fresh output directory for a local rebuild, for example
`pnpm release:pack cli dist/release-check`. The packer writes the CLI
archive, Homebrew formula, and `SHA256SUMS`.

The staging tool bundles the SDK, core, media runtime, native addons, Noto
fonts, the Rust media engine and Node addon, the Live Preview service and
browser assets, VideoToolbox workers and the macOS RSS helper.
The media package ships `dist/kernel-bindings.d.ts`, generated from the Rust
addon. The installed SDK also includes the Node and React types used by its
declarations. The full Homebrew test links the installed SDK into a separate
project and compiles its fixture with `skipLibCheck` disabled.
It checks the Rust protocol, loads the addon, and checks the Mach-O architecture,
deployment target, library paths and executable versions. The CLI archive
uses sorted paths and fixed timestamps and retains its dependencies' license
notices and package manifests. Rust dependency licenses are under
`libexec/licenses/rust/` in the installed package. See the [libvips build source](https://github.com/lovell/sharp-libvips/tree/v1.3.4)
and [component versions](https://github.com/lovell/sharp-libvips/releases/tag/v1.3.4)
for the shared library bundled with sharp.

### CI and release checks

Pull requests and pushes to `main` run two jobs directly on Ubuntu without Docker.
`checks` runs Rust formatting, Clippy, Rust tests, ESLint and Prettier.
`core` checks TypeScript declarations, CLI, preview and tools and runs the fast Vitest
suite. A new push to a PR cancels its previous run.

The daily [OpenCut release](https://github.com/dante-teo/opencut/actions/workflows/release.yml)
workflow runs on Apple Silicon macOS. It checks synthetic media, end-to-end
workflows, native rendering, conformance, Live Preview from the unpacked
archive, Homebrew upgrade and uninstall, SDK linking and installed runtime
behavior. To run it on a branch, select `full` and leave `publish` off.
Leave both options off for a test package with just the release smoke checks.

Scheduled runs never publish. Manual macOS runs save the tested package,
formula and checksums in the `distribution` artifact.

### Publish a release

1. Synchronize the root and workspace package versions. Push the release
   commit to `main` and push a matching `vMAJOR.MINOR.PATCH` tag on that commit.
2. Dispatch [OpenCut release](https://github.com/dante-teo/opencut/actions/workflows/release.yml)
   **once on the tag** with `publish` on and `full` off. A separate dry run
   is optional and builds its own package.
3. After publication, [update the Homebrew tap](#update-the-homebrew-tap).

The `prepare` job builds the Apple Silicon CLI once, installs it through a
temporary Homebrew tap, runs the formula test and verifies a 12-frame render.
The `linux-ci` job then checks the latest **push to main** run of Linux
development for the exact tagged commit. PR, scheduled and manual runs
cannot satisfy this check.

If publication stops at `linux-ci`, check the tagged commit in
[Linux development](https://github.com/dante-teo/opencut/actions/workflows/linux.yml).

- **Missing run** — Check that the tag points to a commit pushed as the
  tip of `main`. The gate fails immediately if it finds no matching push.
- **Failed or cancelled run** — Inspect the original push run. For a
  transient failure, rerun that workflow on the same commit. If a code
  fix is needed, release the corrected commit with a matching version tag.
- **Timeout** — The gate waits up to 30 minutes for a queued or running
  check. Each Linux job has a 20-minute limit. Once the matching push
  succeeds, rerun the failed jobs in the release workflow.

The `publish` job has its own 10-minute limit. It verifies the checksums
and tag, then uploads the tested archive, formula and checksums to a new
GitHub release. An existing release for that tag blocks publication.

### Test Homebrew locally

For a local check with `scripts/release/test-brew.sh`, put an isolated
Homebrew installation first on `PATH` and set
`OPENCUT_TEST_BREW_PREFIX` to its absolute prefix. The script checks that
prefix and its Cellar before installing. Pass the archive and formula with
`OPENCUT_BREW_SMOKE=1` for the short release check. The default full check
also accepts a previous archive and formula as arguments three and four to
test an upgrade from that release.

For local release checks, set `PLAYWRIGHT_BROWSERS_PATH` to the cache
containing the pinned Headless Shell to include graphics package relocation.
Software rendering, Lanczos upscaling, and failure handling run on every host.
The recovery check uses a software recipe when offline interpolation is
unavailable. A passing run can include skipped AI cases. Check the
`skipped` entries in `evaluation.json` for the processor or model reason.
From the checkout, pass an installed executable and a new temporary project
directory outside the checkout to retain the results for local review.

```sh
work="$(mktemp -d)"
bash scripts/release/test-workflows.sh "$(command -v opencut)" "$work/project"
```

To keep results from a local Homebrew installation check, set
`OPENCUT_RELEASE_EVALUATION_DIR` to the absolute path of a new directory
outside the checkout before running the check.

The evaluation records input and output hashes, exact decoded cadence,
command timings, sampled process RSS and workspace/cache usage in
`evaluation.json`. The raw doctor and render results identify the host,
worker versions, profiles and cache keys. Sampled process RSS measures
the CLI and observed descendants. Check system memory pressure separately
for allocations outside those processes. When both UHD outputs are present,
compare the decoded AI and Lanczos results.

## Update the Homebrew tap

Once the GitHub release URL resolves, add the generated `opencut.rb` to
`Formula/opencut.rb` in `dante-teo/homebrew-tap`. Verify with
`brew install dante-teo/tap/opencut` or `brew upgrade dante-teo/tap/opencut`.
Use a new version to replace published artifacts.
