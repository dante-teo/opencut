# Motion authoring study

Keep Anime.js. The bottleneck we could reproduce was the cost of expressing and finding a design. We could reproduce all three new designs with the previous runtime. The first blind trial also showed that a more elaborate idea can make a title harder to follow.

## What informed the design

At 507ea20, OpenCut already had host-seeked Anime.js timelines, scoped SVG helpers, a frame clock, stable randomness, a scene graph with kinetic text and masks, audio analysis, Lottie, Three and shaders. The shared motion module already solved easing and spring sampling. Templates such as LowerThird and BarChart share a surface and familiar reveal. Tideline demonstrates sophisticated choreography but combines many decisions in a single component. The entry skill offered editing and review guides with no dedicated motion route.

- [GSAP](https://github.com/greensock/GSAP) offers timeline position syntax, labels and nesting. Its [specialized skills](https://github.com/greensock/gsap-skills) and [showcase](https://gsap.com/showcase/) make techniques easier to find. [MorphSVG](https://gsap.com/docs/v3/Plugins/MorphSVGPlugin/) gives explicit point correspondence control with shapeIndex and path reversal. That is useful for difficult logos. [Flip](https://gsap.com/docs/v3/Plugins/Flip/) captures state around actual layout changes. In a freshly mounted frame, explicit starting and ending poses are easier to reproduce. Scroll and pointer demonstrations need a scripted clock here.
- [Anime.js](https://github.com/juliangarnier/anime) has [interactive examples](https://animejs.com/), [text splitting](https://animejs.com/documentation/text/splittext/), [layout](https://animejs.com/documentation/layout/) and [morph sampling](https://animejs.com/documentation/svg/morphto/). Its precision option adjusts point sampling. OpenCut can already draw, follow and morph authored paths. The browser demo surface exceeds what a paused, fresh-frame composition should attempt. Keep existing scoped timelines and use pure poses when no DOM measurement is necessary.
- [HyperFrames](https://github.com/heygen-com/hyperframes) organizes [editable blocks](https://hyperframes.heygen.com/catalog/blocks/data-chart) by visual job and steers agents through planning, checking and rendering via [skills](https://github.com/heygen-com/hyperframes/tree/main/skills). We borrowed the idea of looking up a result by intent, showing it in motion and leaving the artwork editable.
- [Remotion](https://github.com/remotion-dev/remotion) pairs a [use-case gallery](https://www.remotion.dev/showcase) with [agent guidance](https://www.remotion.dev/docs/agents/skills), [local sequence clocks](https://www.remotion.dev/docs/sequence) and [sampled springs](https://www.remotion.dev/docs/spring). The studies give each shot a local frame and expose geometry separately from artwork. The new skill loads direction first, recipes when needed and the full graphics contract only for specific details.

All examples use original synthetic artwork. No third-party showcase assets, templates or skill text were incorporated. GSAP was tested separately. Its [standard license](https://gsap.com/community/standard-license/) restricts certain competitive visual builders. We have no clearance determination for distributing an adapter. Revisit if complex morph or measured-layout briefs show a reliable benefit and distribution terms are confirmed.

## Reproduce the rendered comparisons

Use a [built checkout](../../docs/README.md) with the [graphics browser](../../docs/GRAPHICS.md#install-the-optional-react-browser), Python 3 and FFmpeg. Run from the repository root.

Pass a **new run directory** to `compare.py`. The script creates missing parent directories. If the run directory already exists, even if empty, it stops with `FileExistsError` before rendering. To repeat a run or retry after a failure, choose a new name in both commands below. This preserves the earlier exports and logs.

```sh
python3 tests/creative-motion/compare.py conformance-results/motion-run
node apps/cli/dist/index.js render examples/motion/studies/garden.video.ts --encoder software -o conformance-results/motion-run/bloom.mp4
pnpm exec vitest run packages/graphics/src/recipes.test.ts
pnpm exec vitest run --mode e2e tests/integration/cli.e2e.test.ts
node --import tsx --test tests/integration/anime-graphics.native.spec.ts
```

The script renders the studies and saved first drafts. It checks the timing and visibility thresholds, compares all 144 frames of the matched designs, and checks preview frames 120, 65, 14 and 120 against the export. The repeated preview must match exactly. The separate Bloom command renders the flower example.

If a render fails, check the matching log in the run directory. For example, `studies.log` covers the recipe version and `west/render.log` covers the guided reward draft. The frame comparisons are in `psnr.log`. The script replays saved agent code, so no model calls are needed.

[See the rendered studies](../../docs/RECIPES.md). In pair.mp4 the left side is the simple baseline and the right side uses the recipes. The third render, manual.mp4, implements the same enhanced design directly. Each arm uses the same artwork, seed 8042, 640×360 canvas, 24 fps, 144 frames, software encoder and 120 second render limit. The same author constructed these controls. The manual arm was written with knowledge of the design. It isolates expression cost and cannot measure spontaneous invention.

| Task                                                    | Simple | Recipes | Matched manual |
| ------------------------------------------------------- | -----: | ------: | -------------: |
| Voice, first frame at 90% settled bright area of O      |     24 |      15 |             15 |
| Index, frames retaining at least 550 bright disc pixels |  48/48 |   48/48 |          48/48 |
| Bloom, visible 15° sectors at frame 120                 |  19/24 |   24/24 |          24/24 |
| Component bytes after Prettier                          |   1940 |    2148 |           3187 |
| Non-whitespace characters                               |   1066 |    1175 |           1829 |
| Local render seconds in one sequential run              |   7.37 |    7.39 |           7.81 |

The word gains nine frames of bright final-letter visibility. The cards travel on staggered arcs with the center painted last. The burst changes from clustered dots to evenly distributed shrinking streaks. All three treatments add a distinct device (echo, curved reordering, directional emission). These measures capture visibility and spatial distribution. They do not measure beauty, audience response or the diversity of a population of agents.

At matched design the new component uses 32.6% fewer bytes and 35.8% fewer nonspace characters. All 144 decoded frames matched the manual control exactly here. The simple design is shorter still. Shared artwork, library implementation and reading the guides are excluded from the component counts. Render times are single observations. Preview frames 120, 65, 14, 120 had mean absolute RGB errors of 1.217, 1.895, 1.055 and 1.217 on a 0–255 scale against H.264. Repeated preview pixels matched. Thresholds in compare.py tolerate codec variation. Inspect the crossing and reading hold on your target machine since local fonts can change the output.

## Blind first drafts

Two fresh agents using the same inherited model and no parent context worked from the same film.video.ts. Each got one write of up to 3,600 UTF-8 bytes, four shell calls, up to 8,500 additional guide bytes and no render feedback. The supplied hook was useGraphicFrame from @opencut/graphics/react. Both received this brief.

> Create a striking original ident for a night train called NIGHT LINE. Make the journey become the name, with a small amber signal as the visual anchor. Keep the full name readable for the last second. No other text or external assets, use navy #10152c, cream #fff3ce and amber #ffab32.

North used the entry skill at 507ea20 and consulted editing. South used the initial motion and recipe guides. The early guide included a rail underline example, so the overlap with the brief limits conclusions about originality. The saved sources preserve both first writes. The output night-line.mp4 shows north left and south right. A separate blind agent reviewed a reversed-order sheet at six-frame intervals plus frame 71.

| First draft | Bytes | Render | Story /5 | Hierarchy /5 | Rhythm /5 | Reading /5 |
| ----------- | ----: | ------ | -------: | -----------: | --------: | ---------: |
| North       |  2164 | Pass   |        5 |          4.5 |       4.5 |          5 |
| South       |  2011 | Pass   |      4.5 |            4 |         4 |        4.5 |

The train leaving letters in its wake beat the windows transforming into letters. The guided design overlapped window strokes and rushed LINE. Both held the final name. The guide now tells the author to clear old strokes, inspect both ends of the reveal and protect reading time. This experiment preceded the digital-toy brief and those corrections. It establishes neither a quality win nor a first-attempt success advantage for the final skill. For a new trial, randomize guide assignment, keep the same limits, use fresh sessions and judge consecutive playback across multiple unseen briefs. Track unsuccessful builds and revisions too.

### Second trial with the digital-toy direction

Two new agents used the same model, the same hook hint and badge.video.ts. Each could make four shell calls, read 10,500 additional guide bytes and write a single 4,600-byte file. Neither saw the other entry or a render. The prompt was identical apart from the working directory.

> A joyful reward moment in a language app. Three collected stars unlock a badge. Show “3/3” and “Unlocked” comfortably for at least the last 24 frames. Make this feel distinctive and beautifully made.

East (left, 2,837 bytes) used the original entry skill alone. West (right, 2,644 bytes) loaded the motion and recipe guides, 9,105 additional bytes at trial time. Both exports completed. Only West met the brief on the first try. East destructured a number as an object, leaving the display stuck on 0/3. The guided design transformed a three-slot tray into a winged speech badge. Inspection of all 24 final text crops confirmed a clear hold. Both designs used stars, a smiling speech bubble and confetti. The differences were in how the parts moved and what carried through the change.

The script also produces badge-corrected.mp4 by changing only the frame read in East. Two fresh blind agents reviewed the original and corrected pairs separately at eight-frame intervals plus the last frame.

| Review         | Side            | Story /5 | Hierarchy /5 | Rhythm /5 | Reading /5 |
| -------------- | --------------- | -------: | -----------: | --------: | ---------: |
| First draft    | East            |        1 |            3 |         1 |          2 |
| First draft    | West            |        5 |            5 |         5 |          5 |
| Hook corrected | East            |        5 |            5 |         5 |          5 |
| Hook corrected | West, unchanged |        4 |            4 |         4 |          5 |

The second reviewer preferred the corrected lock opening because the goal was clear from the start. They found the winged badge distinctive but the shifting counter distracting. The guides now call out the numeric frame hook, establishing the goal and keeping the counter anchored. These are separate single-reviewer judgments from sampled frames. The unchanged entry received different ratings, a reminder that these scores are subjective. The observed first-draft advantage cannot establish general creative superiority or isolate the effect of API examples from art direction.

## Standalone engine experiment

In an isolated temporary directory with the GSAP license accepted for your use, run the following. This is separate from OpenCut's runtime and workspace dependency graph.

```sh
bench=$(mktemp -d)
printf '{"private":true}' > "$bench/package.json"
pnpm --dir "$bench" add --ignore-scripts gsap@3.15.1
node tests/creative-motion/engines.mjs "$bench"
ffmpeg -framerate 24 -i "$bench/anime/%d.png" -framerate 24 -i "$bench/gsap/%d.png" -filter_complex hstack -pix_fmt yuv420p "$bench/engines.mp4"
```

One author wrote both paused object timelines. Same synthetic SVG letters, quadratic deceleration, 650 ms duration, 130 ms stagger, 32 frames at 24 fps and four extra out-of-order samples per library. Both first implementations passed pose and repeat checks. The harness was subsequently refactored to remove dynamic evaluation. Anime.js 4.5.0 and GSAP 3.15.1 produced 32/32 identical PNGs. The sampling callbacks used 217 and 211 nonspace characters respectively. This small difference does not justify a second runtime. The test does not cover plugin morph quality, interactive layout, installed agent familiarity or runtime integration reliability.
