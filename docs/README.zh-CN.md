<div align="center">

<img src="../apps/preview-web/opencut-icon.png" width="96" height="96" alt="OpenCut 图标" />

# OpenCut

[官网](https://dante-teo.github.io/opencut/) · [English](../README.md) · [快速上手](#快速上手) · [示例](#示例) · [CLI 参考](CLI.md)

**用 TypeScript 剪视频，保存就能看到剪辑变化。**

</div>

OpenCut 是一款在本地运行的开源视频剪辑和渲染工具。剪素材、混音、加字幕、做动态图形，都可以写在一个 `.video.ts` 文件里，用 Git 审阅每次改动。你可以自己动手，也可以和编程助手协作，在浏览器里预览时间线，再从终端导出 MP4。

![OpenCut 实时预览中，彩色片段沿弧线依次落入《程序猿进化史》的时间线。](media/programmer-evolution.webp)

_《程序猿进化史》从 60 个片段的粗剪开始，逐步扩展到 16 条轨道、128 个片段。配乐调整时长，对白拆开再合并，撞击声移到新的节拍上。批量添加片段时加速展示，单次编辑按原速播放。_

[回看 Astra 的 3D 网球演示](media/live-preview-demo.webp)

## Foundry · 3D 机械动画

![齿轮转动，液压滑台分批锁紧。镜头拉远，露出启动后的反应炉全景。](media/foundry.webp)

OpenCut 先用 Three.js 渲染机械模型和动画，再叠加蒸汽、火花和辉光。[查看镜头运动代码](../examples/motion/foundry/camera.ts)，或[在本地渲染带立体声音效的 9 秒短片](../examples/motion/README.md#foundry)。

## 用 OpenCut 做的动画

| [花开](../examples/motion/studies/Garden.tsx)                                             | [动效练习](../examples/motion/studies/studies.tsx)                                              |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| ![按下按钮，进度条逐渐填满，一朵粉色小花绽开笑脸。](../examples/motion/studies/bloom.gif) | ![字母带着重影依次出现，扇形排列的卡片排成方阵，小圆点迸出一圈火花。](media/motion-studies.gif) |

这两段动画都用 TypeScript 和 SVG 制作。点击上方标题查看源码，或浏览[动效配方](RECIPES.md)，把弹性回落、文字入场或火花绽放的效果用到自己的视频里。[在本地渲染这两段动画](../examples/motion/README.md#render-the-readme-animations)。

## 快速上手

### 让助手帮你安装

把下面这段话复制到 Codex，或其他能在你的电脑上运行命令的编程助手。

```text
请参考 https://github.com/dante-teo/opencut 帮我装好 OpenCut。
按适合我电脑的安装指南操作，并确认 OpenCut 可以正常使用。
为我的第一个视频项目建一个文件夹，运行 `opencut skills show`，
阅读并使用内置的 `video-editor` 技能。
打开片头示例的实时预览给我看，或者导出一个我能打开的 MP4 示例。
请用简单的话告诉我项目文件夹在哪里。
```

### 自己安装

安装需要搭载 Apple 芯片且运行 macOS 15 或更新版本的 Mac。内置片头示例无需准备素材。

```sh
brew install dante-teo/tap/opencut
cp -n "$(brew --prefix opencut)/libexec/examples/video/opening-card.video.ts" .
opencut preview opening-card.video.ts --watch --ui
```

修改 `opening-card.video.ts` 里的标题并保存，浏览器中的播放器和时间线就会更新。按 Ctrl+C 停止预览。也可以让预览继续运行，另开一个终端，在同一目录中导出。

开头准备好后就可以播放。即使暂停，OpenCut 也会在后台继续渲染整条时间线。时间尺上的绿色区段可以直接回放。保存修改后，OpenCut 会复用未受影响的区段，重新渲染有变化的部分。整片准备好后，就可以在同一个播放器里拖动进度条、回放和循环播放。

如果希望等整片准备好再开放播放，可以在预览命令后加上 [`--review`](CLI.md#playback-quality-and-buffering)。默认模式会把渲染好的区段保存在本机，重启预览后仍可复用。如需禁用[磁盘缓存](CLI.md#preview-cache-storage)，请在启动前设置 `OPENCUT_LIVE_DISK_BYTES=0`。

```sh
opencut validate opening-card.video.ts
opencut preview frame opening-card.video.ts --frame 24 --output review.png
opencut render opening-card.video.ts --output final.mp4
```

内置 SDK、React 图形所需的可选浏览器，以及本地模型的配置方法，见[安装指南](INSTALL.md)。如果原片分辨率较低，可以在[素材处理步骤](VIDEO_DEFINITIONS.md#ai-enhancement)中指定目标尺寸。支持的 Apple 芯片 Mac 可在本地运行 [SwiftVR](INSTALL.md#swiftvr)，由 OpenCut 自动选择处理分辨率。

## 剪辑代码长什么样

把下面的代码保存为 `hello.video.ts`。在 24 fps 下，48 帧就是两秒。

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

运行 `opencut preview hello.video.ts --watch --ui` 就能看到这张标题卡。同一个定义文件里还可以安排视频片段、音频淡入淡出、字幕、转场和关键帧。CLI 和 SDK 共用同一套时间线求值和渲染逻辑。
[视频即代码参考](VIDEO_DEFINITIONS.md) · [TypeScript SDK](SDK.md)

## 可以拿它做什么

- **看清每次改动。** 在浏览器时间线上拖动查看画面，浏览逐段缩略图和音频波形。保存后，切分、修剪和切点后的片段移动都会以动画呈现。
  [实时预览](CLI.md#live-preview) · [录制剪辑过程](CLI.md#record-a-live-preview-walkthrough)
- **把动态图形做进剪辑。** 在素材上叠加 React 或 SVG 图层，用关键帧或 Anime.js 驱动动画。
  [图形指南](GRAPHICS.md#animejs-motion-graphics) · [逐帧 SVG 项目](GRAPHICS.md#逐帧-svg-项目)
- **用 Python 逐帧生成画面。** 自己写追踪和像素特效，先预览要打磨的几帧，再直接导出成片，省去中间视频的编码步骤。
  [外部帧渲染器与扫光示例](GRAPHICS.md#external-frame-renderers)
- **保留原始录音，随时调整混音。** 给单个片段或一组音轨调整效果顺序，用 `opencut mix inspect edit.video.ts --json` 检查响度、峰值和频谱。
  [音频效果](AUDIO_MIX.md#effect-chains) · [对比混音版本](AUDIO_MIX.md#measure-and-revise)
- **一次剪辑，批量交付。** 给视频定义加上参数，从同一份源码批量渲染横版、竖版和方形视频。
  [批量渲染](CLI.md#batch-rendering)
- **逐帧检查关键画面。** 导出指定帧，或把切点和字幕前后的画面汇总成一张缩略图总览。混合对白和配乐，再交付 MP4 和 SRT 字幕。
  [帧缩略图总览](CLI.md#frame-targeted-contact-sheets) · [对白混音](AUDIO_MIX.md) · [导出指南](EXPORT.md) · [导出进度](CLI.md#whole-export-estimates) · [成片检查](CLI.md#delivery-audit)

## 和编程助手一起剪

运行 `opencut skills show` 可以随时查看内置技能。要让助手自动发现它，请在视频项目文件夹里运行 `opencut skills install`。技能会安装到该文件夹下的 `.agents/skills/video-editor`。

如果同一段话录了好几遍，可以这样告诉助手：“保留说对日期的那一遍，剪掉开头说错的部分。最后一句话还没说完时就切到演示画面，保留原声。剪完检查字幕能不能对上。”

有了[逐词时间戳](CLI.md#compare-takes)，助手就能按选中的原话生成片段和对应的字幕。没有对白的镜头可以直接[查看某几秒的画面和声音](CLI.md#inspect-a-short-source-or-export-window)，无需转写。

[初剪指南](EDITING.md) · [检查成片](REVIEW.md) · [复现剪辑评测](AGENT_EDITING_EVALUATION.md#reproduce)

[实时预览](CLI.md#live-preview)是只读的，会跟随系统切换浅色或深色主题。拖动时间标尺上的橙色手柄就能定位画面。对于有固定 ID 的片段，即使点击播放头竖线与片段重叠的位置，也能选中该片段。点击时间线后，按 **←** 或 **→** 逐帧查看。

点击 **Copy context**，把复制的内容粘贴给助手，再告诉它“让这个标题多停留半秒”。助手修改并保存 `.video.ts` 文件后，预览会自动更新。

[编程助手技能安装指南](INSTALL.md#install-the-agent-skill-in-a-project)

## 示例

- [用 Agent 剪一条竖屏短片](https://dante-teo.github.io/opencut/agent-edit/) 提供合成原片、TypeScript 时间线、字幕和可下载的 MP4 成品。
- [片头卡片](../examples/video/opening-card.video.ts)将动画标题与中文字幕叠在一起，无需准备素材。
- [综合示例](../examples/video/showcase.video.ts)使用仓库生成的测试素材，把画面、音频和字幕剪到一起。参见[示例准备步骤](VIDEO_DEFINITIONS.md#run-the-example)。
- [咖啡演示](../examples/video/coffee.video.ts)模拟重录后语速变慢的情况。说到“pour”时，字幕、特写、标签、音效和淡入效果会一起跟着移动。[对比两个版本](SDK.md#semantic-timing) · [设计思路与源码对比](SEMANTIC_AUTHORING.md)
- [批量短视频](../examples/video/short-batch.video.ts)根据[版本清单](../examples/video/short-batch.variants.json)，从同一份剪辑生成多种宽高比的视频。
- [图片序列超分](CLI.md#upscale-an-image-sequence)可在支持的 Mac 上将连续编号的 JPEG 或 PNG 画面放大到两倍宽高，再合成人物和字幕。中断后重复运行原命令即可复用已校验的帧。
- [外部动画分镜示例](../examples/external-animation/README.md)用同一份镜头表切换审片源和正式源，只重做中间一镜，再逐帧核对画面和声音。交付前可用 [render plan 检查画面放大倍率](CLI.md#video-resolution-and-enlargement)。
- [动态图形示例集](../examples/motion/README.md)包含可参数化的作品，以及使用 Lottie 和 Three.js 的示例。

## 从源码构建

安装 Node.js 24.12 或更新的 24.x 版本、pnpm 11.20.0，以及 Rust 和 Cargo 1.85 或更新版本。在 macOS 上，构建原生辅助组件需要 Xcode 或 Apple 的 Xcode 命令行工具。VideoToolbox AI 组件需要 macOS 26 SDK。渲染预览和导出视频需要 FFmpeg 和 ffprobe。

```sh
pnpm install
pnpm build
pnpm cli --help
```

[源码快速上手](README.md) · [持续集成与发布检查](INSTALL.md#ci-and-release-checks) · [助手指引精简实验与复现方法](../audits/agent-context/RESULTS.md) · [媒体预处理](VIDEO_DEFINITIONS.md#media-preprocessing-recipes) · [转换旧版 JSON 项目](CLI.md#convert-a-legacy-definition)

## 支持 OpenCut

如果 OpenCut 适合你的创作方式，欢迎在 GitHub 上点个 Star，或分享你用它做的视频。[OpenCut GitHub 仓库](https://github.com/dante-teo/opencut)

## 许可证

项目采用 [MIT 许可证](../LICENSE)。随附的 [Noto Sans SC](../packages/media/fonts/OFL.txt) 和 [Noto Emoji](../packages/media/fonts/OFL-NotoEmoji.txt) 字体沿用各自的 SIL 开放字体许可证。Anime.js 的许可信息见[第三方声明](../THIRD_PARTY_NOTICES)。
