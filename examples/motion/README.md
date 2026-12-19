# Motion compositions

Start with [motion direction](../../docs/MOTION.md) and the [animated recipe gallery](../../docs/RECIPES.md).

## Render the README animations

Both examples use original SVG artwork. They need the [React graphics browser](../../docs/GRAPHICS.md#install-the-optional-react-browser) and no footage. From the root of a [built checkout](../../docs/README.md), run these commands with fresh output filenames.

```sh
node apps/cli/dist/index.js render examples/motion/studies/garden.video.ts -o bloom.mp4
node apps/cli/dist/index.js render examples/motion/studies/studies.video.ts -o studies.mp4
```

- **Bloom** runs for five seconds at 960×540 and 24 fps. Edit [Garden.tsx](studies/Garden.tsx) to change the button press, growth and petals. The percentage and meter share one progress value.
- **Kinetic studies** runs for six seconds at 640×360 and 24 fps. Edit [studies.tsx](studies/studies.tsx) for timing and [Art.tsx](studies/Art.tsx) for the letters, cards and colors. Keep the files together when copying this example.

For a quick check, inspect the cards as they cross at frame 70. Change the sign of `arc` in `studies.tsx` and preview the same frame under a new filename to compare the two paths.

```sh
node apps/cli/dist/index.js preview frame examples/motion/studies/studies.video.ts --frame 70 -o crossing.png
```

## Foundry

[Foundry](foundry/assembly.video.ts) starts at the gear train of an industrial
reactor. Twelve hydraulic carriages engage in three groups before the camera
pulls back to show the whole assembly.

![The Foundry reactor with radial steel housings and a luminous turbine](foundry/poster.webp)

The [animated model](foundry/foundry.glb) is included. With OpenCut, its
[Three.js adapter](../../docs/GRAPHICS.md) and FFmpeg on your path, run these
commands from the repository root. Choose a new output directory for each run.

```sh
opencut preview frame examples/motion/foundry/assembly.video.ts --frame 40 -o gears.png
node examples/motion/foundry/render.mjs foundry-take
```

The first pass uses [camera.ts](foundry/camera.ts) to photograph the moving
parts. The second pass reads the resulting plate and adds [steam, sparks and
bloom](foundry/finish.ts) plus a [synthesized stereo score](foundry/sound.mjs).
The finished nine-second shot is `foundry-take/Foundry.mp4` at 1920×1080, 24 fps.
The render script stages the definitions and their local dependencies together.
It synthesizes the score before rendering `plate.mp4`, then uses that plate for
`Foundry.mp4`. The expected final duration is 216 frames and 432,000 stereo
sample pairs at 48 kHz. These counts follow from the composition settings.
To change the geometry or joint timing, edit [forge.mjs](foundry/forge.mjs)
and run `node forge.mjs` inside the example folder after `pnpm i` at the root.

## Other compositions

Each `.video.ts` file contains an editable composition. `waterline` and
`signal` define parameterized variants. `relay` and `parallax` use
the optional Lottie and Three.js adapters. `readiness.video.ts` contains
a custom React canvas graphic with explicit sample readiness.

For the comparison group, prepare the shared footage, audio and adapter
fixtures with `python3 tests/reference-motion/fixtures.py` from a checkout.
The two footage inputs are credited to the White House and the National
Park Service. This command verifies their pinned hashes. Generated media
goes into `tests/fixtures/generated/reference-motion/assets/`.

```sh
opencut validate examples/motion/waterline.video.ts --json
opencut preview frame examples/motion/prism.video.ts --frame 27 -o prism.png
opencut render examples/motion/waterline.video.ts --params examples/motion/waterline-alt.params.json -o waterline.mp4
opencut package examples/motion/relay.video.ts --root . -o relay-bundle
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
