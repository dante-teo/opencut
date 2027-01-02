# Working on OpenCut

Ask before installing optional media tools or modifying user media. Use synthetic fixture inputs.
Preserve originals, approved outputs, licenses, attribution and reproduction inputs.

MP4 exports try VideoToolbox hardware encoding by default. Check `encoder.selected` and report any `encoder.fallbackReason`. Use `--encoder videotoolbox` when hardware is required. Metal composition is automatic for eligible timelines.

## Development

- Use the Node version in `.node-version`, pnpm pinned in `package.json`, stable Rust and Python 3.10+. Install with `pnpm install --frozen-lockfile` and `cargo fetch --locked`. Keep both lockfiles current.
- Follow the [module boundaries](docs/ARCHITECTURE.md). Keep timeline logic independent of codecs. Use existing workspace APIs, typed fixtures and helpers. Justify new dependencies.
- Run `pnpm build` for the CLI and native workers, then `pnpm cli --help`. Type checking alone leaves executables stale.
- Check `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets --locked -- -D warnings`. The lint checks restrict source comments.

## Testing

- Every commit, PR and release should pass `pnpm test`, `cargo test --workspace --frozen` and `python3 -B tests/reference-motion/test_fixtures.py`. Keep unit and internal integration tests fast, deterministic and offline. Use CPU-only code, temporary directories and doubles for network, external programs, services and hardware. Vitest loads source with empty PATH. Focus with `pnpm test packages/core/src/time.test.ts`.
- Put routine Vitest cases in `*.test.ts`. Synchronize races with events, clean up children and files, propagate failures and avoid retries. Keep generated fixtures ignored.
- Run [acceptance checks](docs/ARCHITECTURE.md#running-tests) on demand and for affected changes. Use `*.e2e.test.ts` for built CLI and external applications, `tests/integration/*.native.spec.ts` for media and the browser suite for playback. Keep these out of automatic CI. Add a separate daily workflow only with demonstrated recurring value.
- Run [benchmarks](docs/ARCHITECTURE.md#performance-benchmarks) separately for performance-sensitive changes. Report actual checks, prerequisites and gaps.

## Documentation

Update existing sections in [README](README.md) for overview, installation and usage, [PRODUCT](docs/PRODUCT.md) for requirements and behavior, [ARCHITECTURE](docs/ARCHITECTURE.md) for internals and validation, and [DESIGNS](docs/DESIGNS.md) for design specifications. Record significant decisions and rationale in `docs/adrs/`. Keep agent conventions here. Avoid task reports, plans, placeholders and extra guides. Preserve tooling entry points and legal notices. Check links, the skill reference map and packaged guides when moving sections.
