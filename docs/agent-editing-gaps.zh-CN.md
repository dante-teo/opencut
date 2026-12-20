# Agent 剪辑能力差距与优化顺序

基线为 OpenCut 1.16.1（`2b9f5001dce1b1122a2165edad962beebb570541`）。优先让 Agent 能自行发现调用方式、定位失败、选择要看的片段。已有的 TypeScript 定义继续承担自由编排，CLI 提供可以单独调用的操作。以下建议尚未实施。

## 证据范围

本轮外部搜索与固定版本源码、文档摘录由监控助手提供，仅静态查阅，未运行竞品。以下链接固定到此次查阅的提交。调用成本按所需请求和返回内容推断，未测量耗时、模型表现或画质。

- [MovieStar 的 Agent CLI](https://github.com/jdilla1277/moviestar/blob/b74f07d40b990fa8aa29ea9e6d77d05ec712bef9/README.md#L35-L42)强调结构化反馈、可逆计划和渲染前验证。该快照为 Apache 2.0，README 将许可变更追溯至 v0.7.0，不能外推至旧版。[inspect](https://github.com/jdilla1277/moviestar/blob/b74f07d40b990fa8aa29ea9e6d77d05ec712bef9/app/src/moviestar/cli.py#L5282-L5304)按需密集抽取缩略图和转录，与读取预建索引的 skim 分工，支持范围、间隔、宽度、逐词、OCR 和 dry_run，窗口上限 120 秒。[storyboard](https://github.com/jdilla1277/moviestar/blob/b74f07d40b990fa8aa29ea9e6d77d05ec712bef9/app/src/moviestar/cli.py#L9798-L9821)区分原片与编辑结果时间。[undo](https://github.com/jdilla1277/moviestar/blob/b74f07d40b990fa8aa29ea9e6d77d05ec712bef9/app/src/moviestar/cli.py#L27208-L27231)按命令修订一起撤销关联字段，可限定素材、叠层、音频或合成范围。
- [QCut](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/README.md#L96-L132)（qcut 2026.12.1401，MIT）同时服务人和 Agent。JSON 帮助列出命令和全局参数，compose schema 展示字段、默认值和示例。manifest 涵盖快照、计划、校验、应用、渲染和打包。editor timeline export 需要桌面端运行，compose render 可独立运行。CLI 的 [dry-run](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L310)、[verify-frames](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L640)、[plan-token](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L680)声明及[解析](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L870)、[传递](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L1044)、[调用位置](https://github.com/Quriosity-agent/qcut/blob/1a8a1d4525cb1ae0c2c3571f2151d1d5058989be/qcut/electron/native-pipeline/cli/cli.ts#L1433)不足以证明每个命令都支持这些能力。

仓库旧研究提供三个补充视角。[Video Use](AGENT_EDITING_EVALUATION.md)将声音、文字和画面放在同一窗口，也引入策略审批。前者能减少人工对时，后者会限制自主剪辑。[Diffusion Studio](DIFFUSION_STUDIO.md)让人和 Agent 共享交互文档，OpenCut 可沿用精确帧反馈，无需复制编辑器运行时。[cutscene](COMPETITIVE.md)的校验问题带指针、规则和修复建议，独立交付检查还能发现预览与导出共有的错误。旧报告的基线和历史实测仅适用于各自版本。

## 当前实现与剩余成本

1. **能力发现**。[命令注册与 printHelp](../apps/cli/src/commands.ts)已支持分组和 JSON。条目主要给出名称、用法和部分空参数列表。要区分布尔开关、重复参数以及互斥条件，调用方仍要读用法字符串和文档。QCut 最值得借鉴的是可查询的字段信息。
2. **素材理解**。[media window 与 transcript digest](../apps/cli/src/editing.ts)已有范围采样、RGB 均值和音频 RMS 阈值、可选图片、候选转录与逐词展开。对照 MovieStar，检查一句话附近的画面仍要分别传入同一范围并对齐结果。纯画面任务则不需要转录成本。
3. **时间线编辑**。[SDK 入口](../packages/sdk/src/index.ts)复用核心接口，[补丁入口](../apps/cli/src/timeline-patch.ts)支持试算或输出新定义。图形编辑另需输出路径。[时间线查询](../apps/cli/src/inspection.ts)可选声明元数据或解析结果，但一次只收一个帧号或时间。检查剪点前、中、后三处的完整上下文要调用三次。只查来源采样时可用 `render plan --source-samples --frames`，但它接收交付帧，时间线查询接收项目帧。[采样计划](../packages/core/src/render-source-sampling.ts)把交付帧 `outputFrame` 对应的时间换算为项目帧 `compositionFrame`，向下取整。复查剪点时应按后者对齐。
4. **局部修订**。[语义比较与恢复](../apps/cli/src/revision.ts)通过 `review --semantic --against` 比较显式基线与候选定义，已有分组差异、`reviewBefore`、`reviewAfter` 和可用时的成对复查 `marks`。[恢复补丁生成条件](../packages/core/src/semantic-revision.ts)包括同目录、同帧率、两侧目标可明确匹配且轨道和约束不变。新增、删除或恢复会影响其他引用的共享素材变更不能直接靠该补丁恢复。与 MovieStar 按历史撤销相比，Agent 仍要保存基线，从 `patch` 中选取恢复项并通过 `--restore` 和 `--output` 写出新定义。优先在帮助中说明如何传递标记和补丁，未覆盖的改动可从基线另建候选，保留并行探索能力。
5. **预览反馈**。[接触表](../apps/cli/src/contact-sheet.ts)已能按时间、帧和边界选点，[原片对照](../apps/cli/src/commands.ts)也支持区间。接触表回答画面看起来如何，逐点查询解释哪些层参与。跨两类结果时仍需匹配请求时间、实际项目帧和各素材时间，尤其是变速或叠化处。
6. **错误恢复**。[CLI 错误出口](../apps/cli/src/index.ts)已有 JSON 分类及来源覆盖等专用诊断。但补丁校验把多个字段路径与消息拼成字符串，Agent 要解析文本才能定位数组里的失败操作。可直接保留校验器已有的路径信息。
7. **交付验证**。[发布前读回](../packages/media/src/delivery-verification.ts)与[导出复核](../apps/cli/src/export-verification.ts)已覆盖解码、时间、画面及可选音频和字幕检查。抽样不能证明整片正确，预览一致也不能证明字幕语义正确。保留独立期望值、检查范围和未验证项，无需再设统一审批门槛。

## 建议顺序与验证方式

优先解决跨工作流反复发生、且能直接复用现有数据的成本。其次处理需要额外解码或关联外部文件的请求。以下按收益排序，互不依赖。

1. **P0 按命令查询参数**。保留旧帮助，按需展开三层信息，减少试错。
   - 从注册表读取解析类型和可重复性。字符串选项不代表业务上允许任意文本。
   - 对重点命令复用处理函数的规则和常量。`timeline patch` 要求 `--dry-run` 与 `--output` 二选一，`media window` 的 `--count` 默认为 8。未覆盖的动态约束仍查命令指南，避免在帮助中另存一套默认值。
   - 对 `timeline patch --edit`，按已有 `audioPatchSchema` 和 `timelinePatchSchema` 分别给出必填字段和可试算的最小 JSON 示例。复杂操作语义和素材前置条件仍查指南。

   回归时把公开信息与真实解析和处理结果对照。检查无选项命令和重复 `--candidate` 的顺序，用合成输入验证两种输出选项同时提供或均缺失时拒绝、单选时成功，省略采样数与显式传 8 一致，并逐个试算公开的补丁示例。

2. **P0 结构化修复线索**。优先保留补丁问题的字段路径、操作索引和规则码，区分 JSON 语法错误与字段错误。保留消息、退出码和现有专用诊断。用合成的多操作补丁验证第二项失败可定位、无输出、修正后可重新试算。让 SDK 和 CLI 共享问题数据，由 Agent 决定改法。
3. **P1 多点时间线上下文**。复用单点查询，允许一次请求多个位置，按需选择层、来源或边界。保留输入顺序、请求值和实际项目帧，分别标注每个贡献素材的时间。用合成叠化、重复点、越界点核对单点结果。另用超过 2 秒的合成片段，项目为 30 fps，交付为 60 fps。项目帧 60 在第 2 秒，对应交付帧 120。断言计划的 `outputFrame` 60、120 分别映射到 `compositionFrame` 30、60，逐一对照多点查询，防止把第 1 秒当作第 2 秒。三点查询由三次 CLI 调用降至一次是目标，不能据此承诺解码提速。结果可独立用于修改、预览或复查。
4. **P1 可选关联转录**。让素材窗口按需读取已有时间标注，复用 digest 的范围和逐词逻辑。验证跨界词、来源不匹配和无转录时的旧行为。让 Agent 一次取得同段视听证据，仍可单独取文字或图片，不自动启动识别或 OCR。

第 2 项任务可先覆盖前两项，再按多点复查与对白选段的实际成本扩展。同步更新已有技能的按需入口。保留原始素材、显式新输出和自由 TypeScript 编排。暂缓持久撤销日志、强制计划令牌、桌面依赖、固定剪辑策略和新增模型依赖，它们会为单次查询或并行探索增加无关状态与前置条件。
