<div align="center">

<img src="apps/preview-web/opencut-icon.png" width="96" height="96" alt="OpenCut icon" />

# OpenCut

[Website](https://dante-teo.github.io/opencut/) · [简体中文](#简体中文) · [Quick start](#quick-start) · [Examples](#examples) · [CLI reference](docs/PRODUCT.md#opencut-cli)

**Edit video in TypeScript. See the cut change as you save.**

</div>

OpenCut is an open-source video editing CLI for coding agents. Cut footage, mix
audio, add captions, and build motion graphics in a [channel project](docs/PRODUCT.md#a-channel-in-one-opencut-project) you can
review in Git. Edit it yourself or work with a coding agent, then preview the
timeline in your browser and export an MP4 from the terminal.

![Color-coded clips fly into the Programmer Evolution timeline in OpenCut Live Preview.](docs/media/programmer-evolution.webp)

_Follow **Programmer Evolution** from a 60-clip rough cut to 128 clips across 16 tracks. Watch the music change length, a voice line split and rejoin, and an impact land on a new beat as the scene takes shape. Group additions are sped up. Individual edits play at normal speed._

For 3D shots, [render in ASD3D and import the result](docs/DESIGNS.md#migrate-3d-projects).

## Motion graphics made with OpenCut

| [Bloom](examples/motion/studies/Garden.tsx)                                                         | [Kinetic studies](examples/motion/studies/studies.tsx)                                                                          |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| ![A button press fills a meter and grows a smiling pink flower.](examples/motion/studies/bloom.gif) | ![Letters echo into place, a fan of cards forms a grid, and a dot bursts into a ring of sparks.](docs/media/motion-studies.gif) |

Both animations are built from TypeScript and SVG. Open the source above or
browse the [motion recipes](docs/DESIGNS.md#sample-a-movement) to reuse a spring, a text reveal
or a burst of sparks in your own video. [Run the examples locally](docs/DESIGNS.md#render-the-readme-animations).

## Quick start

### Ask an agent to set it up

Paste this into Codex or another coding agent that can run commands on your computer.

```text
Please set up OpenCut for me using https://github.com/dante-teo/opencut.
Follow the setup guide for my computer and verify that OpenCut works.
Create my first channel with `opencut project init Channel`. Run `opencut skills show`
to read and use the bundled `video-editor` skill.
Show me the starter episode in Live Preview or export a sample MP4
I can open. Tell me where my project is in plain language.
```

### Set it up yourself

Install on an Apple Silicon Mac running macOS 15 or later. The bundled
opening card needs no source footage.

```sh
brew install dante-teo/tap/opencut
opencut project init Channel
cd Channel
opencut project graph .
opencut preview sequences/episode.sequence.ts --watch --ui
```

Change the title in `shots/title.shot.ts` and save. Live Preview updates the
browser player and timeline. Press Ctrl+C to stop the preview, or keep it
running and export from a second terminal in the same directory.

Start watching as soon as the opening is ready. Live Preview prepares the
rest of the cut even while paused. Green sections on the ruler are ready
to replay. [Red sections](docs/PRODUCT.md#diagnose-a-failed-preview) failed to render.
After a save, OpenCut reuses unchanged sections and prepares
the affected ones. Once the complete video is ready, you can seek and
loop through it in the same player. Check the [version in the header](docs/PRODUCT.md#reading-timeline-changes)
to see which save your tab is showing.

Add [`--review`](docs/PRODUCT.md#playback-quality-and-buffering) if you want
Play to stay disabled until the full video is ready. In default mode,
rendered sections can persist across restarts. Set
`OPENCUT_LIVE_DISK_BYTES=0` before launch to disable the
[local cache](docs/PRODUCT.md#preview-cache-storage).

```sh
opencut validate shots/title.shot.ts
opencut preview frame shots/title.shot.ts --frame 24 --output review.png
opencut render sequences/episode.sequence.ts --profile youtube --output deliveries/episode.mp4
```

MP4 exports try VideoToolbox hardware encoding automatically. If the probe
fails, OpenCut reports why and tries software. Use `--encoder videotoolbox`
to require hardware. See [encoder selection](docs/PRODUCT.md#encoder-selection-and-render-progress)
for how to check which encoder ran or reproduce a software export.

For the next episode, add another file under `sequences/` and import the
shots you want to reuse. The [channel example](examples/channel) shares a
signoff between an episode and a trailer. See the [project guide](docs/PRODUCT.md#a-channel-in-one-opencut-project)
for importing media, finding affected edits and managing disk space.

For the bundled SDK, optional React graphics browser, and local model setup,
see the [installation guide](#install-opencut). For low-resolution video,
[set a target size on the source clip](docs/DESIGNS.md#ai-enhancement).
OpenCut can use [SwiftVR](#swiftvr) locally on Apple Silicon.

## What an edit looks like

Save this as `hello.sequence.ts` inside the channel directory. At 24 fps, 48 frames make a two-second title card.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 24,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      clips: [
        {
          at: 0,
          duration: 48,
          text: { content: 'Hello, OpenCut', fontSize: 96 },
        },
      ],
    },
  ],
});
```

Run `opencut preview hello.sequence.ts --watch --ui` to see it. The same definition
can add timed footage, audio fades, subtitles, transitions, and keyframes.
The CLI and SDK use the same timeline evaluator and renderer.
[How Metal composition works and what it speeds up](docs/ARCHITECTURE.md#picture-rendering-on-apple-silicon)
[Video-as-Code reference](docs/DESIGNS.md#video-as-code) · [TypeScript SDK](docs/ARCHITECTURE.md#typescript-sdk)

## What you can do with it

- **See exactly what changed.** Scrub the browser timeline with filmstrips and
  waveforms. Splits, trims, and clips moving after a cut animate on save.
  Loop a reaction with **I**, **O** and **L**, or pin a paused
  frame with **P** and compare it after a save with **B**.
  [Live Preview](docs/PRODUCT.md#live-preview) · [Record an editing walkthrough](docs/PRODUCT.md#record-a-live-preview-walkthrough)
- **Build motion graphics into the edit.** Layer React or SVG over footage and
  drive animations with keyframes or Anime.js.
  [Graphics guide](docs/DESIGNS.md#animejs-motion-graphics)
- **Generate frames with Python.** Use your own tracking data or pixel effects,
  preview a short range, then export without encoding an intermediate video.
  [External frame renderers](docs/DESIGNS.md#external-frame-renderers)
- **Shape the sound without changing the recordings.** Reorder effects on a clip
  or a group of tracks, then check loudness, peaks and the frequency spectrum
  with `opencut mix inspect edit.sequence.ts --json`.
  [Audio effects](docs/DESIGNS.md#effect-chains) · [Compare mixes](docs/DESIGNS.md#measure-and-revise)
- **Render a whole set of deliverables.** Parameterize a definition and batch
  render landscape, portrait, and square videos from the same source.
  [Batch rendering](docs/PRODUCT.md#batch-rendering) · [Export progress](docs/PRODUCT.md#whole-export-estimates)
- **Resume a long export.** [Plan disk use and reuse completed picture ranges](docs/PRODUCT.md#plan-and-resume-a-long-export)
  with the same timeline and cache directory. After an edit,
  [compare plans](docs/PRODUCT.md#reuse-picture-between-exports) to see which ranges need rebuilding.
- **Compare two exports.** View them side by side, loop a cut and switch
  between mixes without losing your place.
  [Compare versions and mixes offline](docs/PRODUCT.md#compare-versions-and-mixes-offline)
- **Review the frames that matter.** Export a specific frame or build a contact
  sheet around cuts and captions. Mix dialogue and music, then deliver an MP4
  and an SRT.
  [Contact sheets](docs/PRODUCT.md#frame-targeted-contact-sheets) · [Dialogue mix](docs/DESIGNS.md#professional-dialogue-mix) · [Export guide](docs/PRODUCT.md#export) · [Delivery audit](docs/PRODUCT.md#delivery-audit)

## Edit with a coding agent

Run `opencut skills show` to read the skill on demand. For automatic discovery,
run `opencut skills install` in your project folder. The skill lives at
`.agents/skills/video-editor` inside that folder.

For a few takes of the same scene, try asking your agent to “keep the
corrected date, cut the false start, and show the demo while the speaker
finishes the sentence. Check that the captions still match the new cut.”

With [word timings](docs/PRODUCT.md#compare-takes), the agent can turn a quote
into a clip and matching captions. For a shot without dialogue, it can
[inspect a short window](docs/PRODUCT.md#inspect-a-short-source-or-export-window)
of picture and sound without transcribing anything.

[First-cut guide](docs/PRODUCT.md#from-rushes-to-a-first-cut) · [Review the export](docs/PRODUCT.md#review-the-actual-cut) · [Reproduce the editing evaluation](docs/ARCHITECTURE.md#reproduce)

[Live Preview](docs/PRODUCT.md#live-preview) is read-only and follows your system’s
light or dark theme. Drag the orange handle on the ruler to seek. Click a clip
with a stable ID to select it, even where the playhead crosses it. With the
timeline focused, use **Left** or **Right** to step one frame at a time.

Click **Copy context** and paste the result into your agent chat with a request
such as “Keep this title on screen for another half second.” The agent edits
the `.sequence.ts` file and the browser updates on save.

[Agent skill installation guide](#install-the-agent-skill-in-a-project)

## Examples

- [Agent-assisted short](https://dante-teo.github.io/opencut/agent-edit/) trims synthetic footage, preserves speech, adds captions, and exports a vertical MP4.
- [Opening card](examples/video/opening-card.sequence.ts) pairs an animated title with a Chinese subtitle and needs no source footage.
- [Showcase](examples/video/showcase.sequence.ts) brings footage, audio, and captions together with the repository’s synthetic media. Follow the [showcase setup](docs/DESIGNS.md#run-the-example).
- [Coffee demo](examples/video/coffee.sequence.ts) shows how a caption, cutaway, label, sound effect and fade follow the word “pour” after a retake. [Compare both versions](docs/ARCHITECTURE.md#semantic-timing) · [Design and source comparison](docs/adrs/0001-semantic-timing.md)
- [Batch shorts](examples/video/short-batch.sequence.ts) generates multiple aspect ratios from one edit using a [variant manifest](examples/video/short-batch.variants.json).
- [Image sequence upscaling](docs/PRODUCT.md#upscale-an-image-sequence) doubles the width and height of numbered JPEG or PNG frames before compositing. On supported Macs, you can resume interrupted jobs.
- [External animation](docs/DESIGNS.md#cut-an-external-animation-by-shot) uses one shot list for review and delivery, replaces a single shot and checks frame order and audio sync.
- [Motion gallery](docs/DESIGNS.md#motion-compositions) includes parameterized compositions and examples using Lottie.

## Documentation

- [Product requirements and CLI reference](docs/PRODUCT.md)
- [Authoring, graphics and audio specifications](docs/DESIGNS.md)
- [Architecture, SDK, validation and releases](docs/ARCHITECTURE.md)
- [Development conventions](AGENTS.md) · [Architecture decisions](docs/adrs)

## Build from source

Install Node.js 24.12+ within the 24.x series, pnpm 11.20.0, and Rust and
Cargo 1.85+. For `pnpm lint`, install Python 3.10 or newer and ensure
`python3` is on your PATH. On macOS, install Xcode or Apple’s Command Line Tools for Xcode
for native helpers. VideoToolbox AI workers require the macOS 26 SDK.
Install FFmpeg and ffprobe for rendered previews and video export.

```sh
pnpm install --frozen-lockfile
cargo fetch --locked
pnpm build
pnpm cli --help
```

For routine development, run `pnpm test` after fetching dependencies. It checks
the source without building the CLI or requiring FFmpeg, a browser or
Docker. See [Running tests](docs/ARCHITECTURE.md#running-tests) for focused
checks and media tests.

[Source quick start](docs/PRODUCT.md#opencut-quick-start) · [CI and release checks](docs/ARCHITECTURE.md#ci-and-release-checks) · [Media preprocessing](docs/DESIGNS.md#media-preprocessing-recipes) · [Channel projects and retention](docs/PRODUCT.md#a-channel-in-one-opencut-project)

## Install OpenCut

### Homebrew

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
[doctor report](docs/PRODUCT.md#check-the-installation) describes hardware, media
tools, graphics, and optional AI models.

If you have an older OpenCut installation, run `type -a opencut` to see which
copy your shell runs first. You can call the Homebrew copy directly with
`"$(brew --prefix opencut)/bin/opencut"`.

Run the CLI from any directory. A trusted `.shot.ts` or `.sequence.ts` target can import
`@opencut/sdk` and use relative imports such as `./scenes.ts`. OpenCut
resolves `@opencut/sdk` to its bundled copy when the project has no local SDK.
Third-party imports resolve from the definition's project.

The installed guides and examples are under `$(brew --prefix opencut)/libexec`.
To create a [channel project](docs/PRODUCT.md#a-channel-in-one-opencut-project), choose a parent directory where
`Channel` does not yet exist. The starter shot needs no media files.

```sh
opencut project init Channel
cd Channel
opencut preview frame shots/title.shot.ts --frame 0 -o preview.png
opencut render shots/title.shot.ts -o final.mp4
```

### Install the agent skill in a project

Read the bundled editing skill from any directory. Use `--help` to list the
available guides and `--reference` to open one offline.

```sh
opencut skills show
opencut skills show --help
opencut skills show --reference references/projects.md
opencut skills show --reference references/editing.md
```

To enable automatic discovery by Codex or another agent, run the installer in
the video project.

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

### Move from OpenCut Review

OpenCut Review, the Electron preview app, has been retired. To open an existing
project in the browser and see updates as you edit, run:

```sh
opencut preview edit.sequence.ts --watch --ui
```

See [Live Preview controls and options](docs/PRODUCT.md#live-preview). Use
`opencut preview edit.sequence.ts --watch` to print MP4 paths as the project
changes. For a preview file you can keep or share, use
[a clip preview](docs/DESIGNS.md#inspect-preview-and-render).

### Use the bundled SDK from a Node project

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
Replace `edit.sequence.ts` with your definition. This also checks the SDK declarations.

```sh
node "$(brew --prefix opencut)/libexec/node_modules/typescript/lib/tsc.js" \
  --ignoreConfig --noEmit --module NodeNext --strict --skipLibCheck false \
  --allowImportingTsExtensions edit.sequence.ts
```

For type checking `@opencut/graphics` imports, link the bundled graphics
package from the same install.

```sh
ln -s "$(brew --prefix opencut)/libexec/node_modules/@opencut/graphics" node_modules/@opencut/graphics
```

See the [TypeScript SDK guide](docs/ARCHITECTURE.md#typescript-sdk) for examples.

### Optional React graphics

OpenCut uses the pinned Chromium Headless Shell to render React graphics. Follow the [graphics browser setup](docs/DESIGNS.md#install-the-optional-react-browser)
on each machine that renders a React composition. Static SVG renders
without a browser.

### Optional AI

`opencut doctor --json` reports native worker versions, hardware, VideoToolbox configurations and model status for sample input sizes. Apple manages those models with macOS. Offline interpolation needs macOS 15.4 or later. VideoToolbox requires macOS 26 or later for low-latency interpolation, super-resolution and denoising. Hardware, input format, dimensions and model readiness also affect support. Selecting an unavailable recipe fails with a diagnostic.

#### SwiftVR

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
package metadata. Render a short [test clip](docs/DESIGNS.md#ai-enhancement)
to verify that the model loads and processes frames.

Rendering runs offline. Only one SwiftVR job at a time can load the model
in this environment. Allow memory for MLX GPU allocations beyond the native
process memory budget.

#### Dialogue separation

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
[Local transcription setup](docs/PRODUCT.md#local-transcription-and-corrected-timing)

## 简体中文

OpenCut 是一款在本地运行的开源视频剪辑和渲染工具。剪素材、混音、加字幕、做动态图形，都可以在同一个[频道工程](docs/PRODUCT.md#a-channel-in-one-opencut-project)中完成，用 Git 审阅每次改动。你可以自己动手，也可以和编程助手协作，在浏览器里预览时间线，再从终端导出 MP4。

![OpenCut 实时预览中，彩色片段沿弧线依次落入《程序猿进化史》的时间线。](docs/media/programmer-evolution.webp)

_《程序猿进化史》从 60 个片段的粗剪开始，逐步扩展到 16 条轨道、128 个片段。配乐调整时长，对白拆开再合并，撞击声移到新的节拍上。批量添加片段时加速展示，单次编辑按原速播放。_

3D 镜头请用 ASD3D 渲染后再导入 OpenCut。[迁移说明](docs/DESIGNS.md#migrate-3d-projects)

### 用 OpenCut 做的动画

| [花开](examples/motion/studies/Garden.tsx)                                             | [动效练习](examples/motion/studies/studies.tsx)                                                      |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| ![按下按钮，进度条逐渐填满，一朵粉色小花绽开笑脸。](examples/motion/studies/bloom.gif) | ![字母带着重影依次出现，扇形排列的卡片排成方阵，小圆点迸出一圈火花。](docs/media/motion-studies.gif) |

这两段动画都用 TypeScript 和 SVG 制作。点击上方标题查看源码，或浏览[动效配方](docs/DESIGNS.md#sample-a-movement)，把弹性回落、文字入场或火花绽放的效果用到自己的视频里。[在本地渲染这两段动画](docs/DESIGNS.md#render-the-readme-animations)。

### 快速上手

#### 让助手帮你安装

把下面这段话复制到 Codex，或其他能在你的电脑上运行命令的编程助手。

```text
请参考 https://github.com/dante-teo/opencut 帮我装好 OpenCut。
按适合我电脑的安装指南操作，并确认 OpenCut 可以正常使用。
为我的第一个视频项目建一个文件夹，运行 `opencut skills show`，
阅读并使用内置的 `video-editor` 技能。
打开片头示例的实时预览给我看，或者导出一个我能打开的 MP4 示例。
请用简单的话告诉我项目文件夹在哪里。
```

#### 自己安装

安装需要搭载 Apple 芯片且运行 macOS 15 或更新版本的 Mac。内置片头示例无需准备素材。

```sh
brew install dante-teo/tap/opencut
opencut project init Channel
cd Channel
opencut preview shots/title.shot.ts --watch --ui
```

修改 `shots/title.shot.ts` 里的标题并保存，浏览器中的播放器和时间线就会更新。按 Ctrl+C 停止预览。也可以让预览继续运行，另开一个终端，在同一目录中导出。

开头准备好后就可以播放。即使暂停，OpenCut 也会在后台继续渲染整条时间线。时间尺上的绿色区段可以直接回放。保存修改后，OpenCut 会复用未受影响的区段，重新渲染有变化的部分。整片准备好后，就可以在同一个播放器里拖动进度条、回放和循环播放。

如果希望等整片准备好再开放播放，可以在预览命令后加上 [`--review`](docs/PRODUCT.md#playback-quality-and-buffering)。默认模式会把渲染好的区段保存在本机，重启预览后仍可复用。如需禁用[磁盘缓存](docs/PRODUCT.md#preview-cache-storage)，请在启动前设置 `OPENCUT_LIVE_DISK_BYTES=0`。

```sh
opencut validate shots/title.shot.ts
opencut preview frame shots/title.shot.ts --frame 24 --output review.png
opencut render shots/title.shot.ts --output final.mp4
```

内置 SDK、React 图形所需的可选浏览器，以及本地模型的配置方法，见[安装指南](#install-opencut)。如果原片分辨率较低，可以在[素材处理步骤](docs/DESIGNS.md#ai-enhancement)中指定目标尺寸。支持的 Apple 芯片 Mac 可在本地运行 [SwiftVR](#swiftvr)，由 OpenCut 自动选择处理分辨率。

制作下一期视频时，在 `sequences/` 下新建文件，导入需要复用的镜头。[频道示例](examples/channel)中的正片和预告片共用同一个片尾。修改共享素材前，可以运行 `opencut project graph . --json` 查看哪些视频会受影响。磁盘清理默认关闭，详见[项目指南](docs/PRODUCT.md#a-channel-in-one-opencut-project)。

### 剪辑代码长什么样

在频道项目目录中，把下面的代码保存为 `hello.sequence.ts`。在 24 fps 下，48 帧就是两秒。

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 24,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      clips: [
        {
          at: 0,
          duration: 48,
          text: { content: '你好，OpenCut', fontSize: 96 },
        },
      ],
    },
  ],
});
```

运行 `opencut preview hello.sequence.ts --watch --ui` 就能看到这张标题卡。同一个定义文件里还可以安排视频片段、音频淡入淡出、字幕、转场和关键帧。CLI 和 SDK 共用同一套时间线求值和渲染逻辑。
[视频即代码参考](docs/DESIGNS.md#video-as-code) · [TypeScript SDK](docs/ARCHITECTURE.md#typescript-sdk)

### 可以拿它做什么

- **看清每次改动。** 在浏览器时间线上拖动查看画面，浏览逐段缩略图和音频波形。保存后，切分、修剪和切点后的片段移动都会以动画呈现。
  [实时预览](docs/PRODUCT.md#live-preview) · [录制剪辑过程](docs/PRODUCT.md#record-a-live-preview-walkthrough)
- **把动态图形做进剪辑。** 在素材上叠加 React 或 SVG 图层，用关键帧或 Anime.js 驱动动画。
  [图形指南](docs/DESIGNS.md#animejs-motion-graphics) · [逐帧 SVG 项目](docs/DESIGNS.md#逐帧-svg-项目)
- **用 Python 逐帧生成画面。** 自己写追踪和像素特效，先预览要打磨的几帧，再直接导出成片，省去中间视频的编码步骤。
  [外部帧渲染器与扫光示例](docs/DESIGNS.md#external-frame-renderers)
- **保留原始录音，随时调整混音。** 给单个片段或一组音轨调整效果顺序，用 `opencut mix inspect edit.sequence.ts --json` 检查响度、峰值和频谱。
  [音频效果](docs/DESIGNS.md#effect-chains) · [对比混音版本](docs/DESIGNS.md#measure-and-revise)
- **一次剪辑，批量交付。** 给视频定义加上参数，从同一份源码批量渲染横版、竖版和方形视频。
  [批量渲染](docs/PRODUCT.md#batch-rendering)
- **逐帧检查关键画面。** 导出指定帧，或把切点和字幕前后的画面汇总成一张缩略图总览。混合对白和配乐，再交付 MP4 和 SRT 字幕。
  [帧缩略图总览](docs/PRODUCT.md#frame-targeted-contact-sheets) · [对白混音](docs/DESIGNS.md#professional-dialogue-mix) · [导出指南](docs/PRODUCT.md#export) · [导出进度](docs/PRODUCT.md#whole-export-estimates) · [成片检查](docs/PRODUCT.md#delivery-audit)

### 和编程助手一起剪

运行 `opencut skills show` 可以随时查看内置技能。要让助手自动发现它，请在视频项目文件夹里运行 `opencut skills install`。技能会安装到该文件夹下的 `.agents/skills/video-editor`。

如果同一段话录了好几遍，可以这样告诉助手：“保留说对日期的那一遍，剪掉开头说错的部分。最后一句话还没说完时就切到演示画面，保留原声。剪完检查字幕能不能对上。”

有了[逐词时间戳](docs/PRODUCT.md#compare-takes)，助手就能按选中的原话生成片段和对应的字幕。没有对白的镜头可以直接[查看某几秒的画面和声音](docs/PRODUCT.md#inspect-a-short-source-or-export-window)，无需转写。

[初剪指南](docs/PRODUCT.md#from-rushes-to-a-first-cut) · [检查成片](docs/PRODUCT.md#review-the-actual-cut) · [复现剪辑评测](docs/ARCHITECTURE.md#reproduce)

[实时预览](docs/PRODUCT.md#live-preview)是只读的，会跟随系统切换浅色或深色主题。拖动时间标尺上的橙色手柄就能定位画面。对于有固定 ID 的片段，即使点击播放头竖线与片段重叠的位置，也能选中该片段。点击时间线后，按 **←** 或 **→** 逐帧查看。

点击 **Copy context**，把复制的内容粘贴给助手，再告诉它“让这个标题多停留半秒”。助手修改并保存 `.sequence.ts` 文件后，预览会自动更新。

[编程助手技能安装指南](#install-the-agent-skill-in-a-project)

### 示例

- [用 Agent 剪一条竖屏短片](https://dante-teo.github.io/opencut/agent-edit/) 提供合成原片、TypeScript 时间线、字幕和可下载的 MP4 成品。
- [片头卡片](examples/video/opening-card.sequence.ts)将动画标题与中文字幕叠在一起，无需准备素材。
- [综合示例](examples/video/showcase.sequence.ts)使用仓库生成的测试素材，把画面、音频和字幕剪到一起。参见[示例准备步骤](docs/DESIGNS.md#run-the-example)。
- [咖啡演示](examples/video/coffee.sequence.ts)模拟重录后语速变慢的情况。说到“pour”时，字幕、特写、标签、音效和淡入效果会一起跟着移动。[对比两个版本](docs/ARCHITECTURE.md#semantic-timing) · [设计思路与源码对比](docs/adrs/0001-semantic-timing.md)
- [批量短视频](examples/video/short-batch.sequence.ts)根据[版本清单](examples/video/short-batch.variants.json)，从同一份剪辑生成多种宽高比的视频。
- [图片序列超分](docs/PRODUCT.md#upscale-an-image-sequence)可在支持的 Mac 上将连续编号的 JPEG 或 PNG 画面放大到两倍宽高，再合成人物和字幕。中断后重复运行原命令即可复用已校验的帧。
- [外部动画分镜示例](docs/DESIGNS.md#cut-an-external-animation-by-shot)用同一份镜头表切换审片源和正式源，只重做中间一镜，再逐帧核对画面和声音。交付前可用 [render plan 检查画面放大倍率](docs/PRODUCT.md#video-resolution-and-enlargement)。
- [动态图形示例集](docs/DESIGNS.md#motion-compositions)包含可参数化的作品，以及使用 Lottie 的示例。

### 从源码构建

安装 Node.js 24.12 或更新的 24.x 版本、pnpm 11.20.0，以及 Rust 和 Cargo 1.85 或更新版本。在 macOS 上，构建原生辅助组件需要 Xcode 或 Apple 的 Xcode 命令行工具。VideoToolbox AI 组件需要 macOS 26 SDK。渲染预览和导出视频需要 FFmpeg 和 ffprobe。

```sh
pnpm install
pnpm build
pnpm cli --help
```

[源码快速上手](docs/PRODUCT.md#opencut-quick-start) · [持续集成与发布检查](docs/ARCHITECTURE.md#ci-and-release-checks) · [媒体预处理](docs/DESIGNS.md#media-preprocessing-recipes)

## Support OpenCut

If OpenCut fits the way you want to make video, give it a star on GitHub
or share a video you made with it. [OpenCut on GitHub](https://github.com/dante-teo/opencut)

## License

[MIT](LICENSE). The bundled [Noto Sans SC](packages/media/fonts/OFL.txt)
and [Noto Emoji](packages/media/fonts/OFL-NotoEmoji.txt) fonts retain their SIL Open
Font Licenses. See the [third-party notices](THIRD_PARTY_NOTICES) for Anime.js.
