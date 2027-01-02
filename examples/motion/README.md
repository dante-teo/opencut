# Motion compositions

Start with [motion direction](../../docs/MOTION.md) and the [animated recipe gallery](../../docs/RECIPES.md).

## Render the README animations

Both examples use original SVG artwork. They need the [React graphics browser](../../docs/GRAPHICS.md#install-the-optional-react-browser) and no footage. From the root of a [built checkout](../../docs/README.md), run these commands with fresh output filenames.

```sh
node apps/cli/dist/index.js render examples/motion/studies/garden.sequence.ts -o bloom.mp4
node apps/cli/dist/index.js render examples/motion/studies/studies.sequence.ts -o studies.mp4
```

- **Bloom** runs for five seconds at 960×540 and 24 fps. Edit [Garden.tsx](studies/Garden.tsx) to change the button press, growth and petals. The percentage and meter share one progress value.
- **Kinetic studies** runs for six seconds at 640×360 and 24 fps. Edit [studies.tsx](studies/studies.tsx) for timing and [Art.tsx](studies/Art.tsx) for the letters, cards and colors. Keep the files together when copying this example.

For a quick check, inspect the cards as they cross at frame 70. Change the sign of `arc` in `studies.tsx` and preview the same frame under a new filename to compare the two paths.

```sh
node apps/cli/dist/index.js preview frame examples/motion/studies/studies.sequence.ts --frame 70 -o crossing.png
```

## Other compositions

Each `.sequence.ts` file contains an editable composition. `waterline` and
`signal` define parameterized variants. `relay` uses the optional Lottie adapter. `readiness.sequence.ts` contains
a custom React canvas graphic with explicit sample readiness.

For the comparison group, prepare the shared footage, audio and adapter
fixtures with `python3 tests/reference-motion/fixtures.py` from a checkout.
The two footage inputs are credited to the White House and the National
Park Service. This command verifies their pinned hashes. Generated media
goes into `tests/fixtures/generated/reference-motion/assets/`.

```sh
opencut validate examples/motion/waterline.sequence.ts --json
opencut preview frame examples/motion/prism.sequence.ts --frame 27 -o prism.png
opencut render examples/motion/waterline.sequence.ts --params examples/motion/waterline-alt.params.json -o waterline.mp4
opencut package examples/motion/relay.sequence.ts --root . -o relay-bundle
```

Use the [graphics reference](../../docs/GRAPHICS.md) for the authoring
contract. Run `python3 tests/reference-motion/compare.py --help` for the decoded
comparison checks.

### Regenerate the comparison examples

From the repository root, run `pnpm exec node tests/reference-motion/examples.mjs`.
This overwrites the Field Notes, Prism, Waterline and Signal definitions and
both `*-alt.params.json` files in this directory. Copy a definition before
experimenting if you want to keep your edits.

For changes that should survive regeneration, edit the
[scene generator](../../tests/reference-motion/examples.mjs),
[Field Notes captions](../../tests/reference-motion/field-captions.json) or
[Waterline chart](../../tests/reference-motion/station-chart.ts).
The chart helper builds both the default and alternate readings. Review
`git diff -- examples/motion` after regenerating to catch unintended changes.
