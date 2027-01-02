# Roll and impact

Use the [graphics commands](../../docs/GRAPHICS.md#frame-driven-svg-projects) with this directory instead of `chart`, using the roll-specific package commands below. For scheduled/manual rendering, first create the synthetic inputs here with FFmpeg (no overwrite):

```sh
ffmpeg -n -f lavfi -i 'testsrc2=size=360x640:rate=60:duration=3' -pix_fmt yuv420p plate.mp4
ffmpeg -n -f lavfi -i 'sine=frequency=1200:sample_rate=48000:duration=0.2' -af 'afade=t=out:st=0:d=0.18' hit.wav
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts
opencut preview edit.sequence.ts --watch --ui
```

Edit `shield.ts` (imported by `art.ts`) or the declared `palette.json` while reviewing. `Rail.tsx` is independent. In `cut.ts`, move `impact` from 42 to 51: contact and tone move from 1.4 to 1.7 seconds. The clip starts at 12 with six frames trimmed. Only the definition converts this cue to source time. The delivery profile uses the native 60 fps plate.

```sh
opencut preview frame edit.sequence.ts --profile delivery --frame 84 --quality quality -o contact.png
opencut preview clip edit.sequence.ts --profile delivery --from 80 --to 90 --size 720 --quality quality --picture-cache ./cache -o contact.mp4
opencut render edit.sequence.ts --profile delivery --picture-cache ./cache -o delivery.mp4
```

Package into a fresh destination, separate from the chart. Stop if packaging fails.

```sh
opencut package edit.sequence.ts --output ../roll-bundle && opencut package verify ../roll-bundle
# Transfer only roll-bundle to a clean runtime host. From its parent:
opencut package verify ./roll-bundle && opencut render ./roll-bundle/opencut.bundle.sequence.ts -o roll-relocated.mp4
```

Asdtoon 0.3.2's `dist/scene.d.ts`, `dist/scene.js` and `docs/API.md` specify `scene.renderSVG(time, size, idPrefix)`: a number is seconds, not `frames(index)`. The scene owns the 720 × 1280 viewBox; size sets the requested surface. One scene item keeps definitions and references together. Each request builds a private scene around immutable original vector art. Each image is a separate SVG document, so the stable `roll-` prefix can repeat across clips. Do not import the Node writer. The hex check validates a palette value, not arbitrary SVG.
