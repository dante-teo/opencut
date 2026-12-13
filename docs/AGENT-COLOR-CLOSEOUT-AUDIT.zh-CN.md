# 面向剪辑 Agent 的色彩诊断与结案审计

优先补齐区域色彩证据，再评估活跃缓存的结案资格。两项能力分别沿用 `review` 和 `inspect dependencies`。本文只审计所给代码快照，未访问客户工程、媒体或设备，未运行构建或测试。案例中的亮度变化、16 个目录和约 604 MiB 均来自需求描述，不能当作本次测量结果。下文的验证步骤只使用隔离的合成工程。

## 已核实的调用链

- `apps/cli/src/export-review.ts:20–57` 的 `review export` 要求输出目录，提供 `--source-mapping` 时还要求 `--definition`。入口经 `exportSourceMappingSchema` 解析映射，将报告和定义加载器交给 `createExportReview`，从报告读取质量和字幕设置，并支持 JSON。合成验证可省略定义传入映射，预期用法错误，再带定义检查输出。此入口与单帧比较须分开核对。
- `apps/cli/src/dependencies.ts:56` → `packages/core/src/video-dependencies.ts:83`、`packages/core/src/video-dependencies.ts:530–687`。依赖完整时用 `compileVideoInput` 收集当前步骤，按键和未决的素材 ID、步骤关联历史记录。`readCompileReceipts` 汇总所有者、格式、本工程成功记录和交付引用，检查直接输入及真实路径别名。无法核验或编译中的记录阻断，旧记录按可解析性保护键或阻断。合成验证可让两个定义共用键，再分别加入输入别名、旧记录和中断记录，检查保护原因与 `receiptDiagnostics`。`rebuildableKeys` 此处只收集 `reuse`，单凭命中不能证明移走缓存后工具和输入仍可用。
- `packages/core/src/video-dependencies.ts:844–983` 的 `applyVideoCleanup` 已有显式 `closeout` 分支。实际有候选且计划匹配时申请独占租约，成功后重查，最终释放。结案分支检查计划、阻断原因和交付身份，预演返回 `wouldMove`，执行调用 `trashReviewedCacheEntry`，分列移动与跳过，永久释放量为零。默认分支仍用 `removeReviewedCacheEntry`。合成验证分别传旧计划、持有冲突租约、替换交付、预演和模拟回收失败，检查 `plan-changed`、`cache-in-use`、零移动和 `partial`，避免重复实现执行器。

## 一、成片色彩诊断

### 现有比较链路

| 代码位置                                                                                                      | 可直接复用                                                                                                                                                                                   | 边界及合成验证（未执行）                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/cli/src/revision.ts:323–436`，`runSourceComparison`                                                     | 接受 MP4、定义、输出目录和时间戳或帧区间。解析 revision evidence、指纹、编辑参数及处理设置，将 `--source-clip` 与可选映射传给 `reviewSourcePicture`。支持 JSON 和 HTML。                     | 时间戳经项目预览换算为起始帧，默认取约一秒并允许按片段缩短。用同时可见的两张合成图分别测试省略、指定片段 ID，以及混用时间戳与帧区间的错误。                                                      |
| `packages/core/src/video-source-review.ts:288–375`                                                            | 校验范围落在一个可见图像或视频片段内，取得原始及处理后媒体，调用 `geometry`、`originalRecipeBounds` 及速度换算，处理旋转与像素宽高比。检查原始、处理后及交付文件身份。                       | 用带坐标网格的非方形合成图测试裁切与旋转，再在比较期间替换合成输入，预期身份检查失败。选定片段并不能证明该片段在区域内没有遮挡。                                                                 |
| `packages/core/src/video-source-review.ts:376–450`、`packages/core/src/video-source-review.ts:498–540`        | 静态图经 `resolvePictureFraming` 和 `stillPanels` 输出单帧。视频经 `motionPanels` 将原始与处理后图层分别以 `fast` 质量渲染到临时 MP4。结果保留原始、处理后、交付元数据、源时间、取景和面板。 | 静态分支传入动画存在标志，所见调用不足以证明逐帧空间逆映射，也未证明静态图已有独立处理后像素面板。视频临时编码和缩放会引入额外差异。用无损色块及有损交付对照，分别核对面板数量、尺寸与采样来源。 |
| `packages/core/src/video-source-review.ts:498–525`                                                            | 返回 `mapping.status`、片段 ID、项目与交付起始帧。手工映射标为 `unverified`，自动路径返回 `verified`。                                                                                       | 用同一合成项目分别传报告及人工映射，核对状态。该状态描述时间及片段对应关系，不能直接沿用为区域像素匹配的置信度。                                                                                 |
| `packages/media/src/probe.ts:24–58`、`packages/media/src/probe.ts:104–174`、`packages/media/src/probe.ts:298` | `imageIcc` 与视频流标签独立。可读取 `colorPrimaries`、`colorTransfer`、`colorSpace`（矩阵标签）、`colorRange`、`pixelFormat`、色度位置、旋转和 HDR 元数据提示。                              | 对像素相同、标签不同或缺失的合成媒体核对 `sources`。保留未知值，分别记录文件声明与解码器实际采用的参数。标签本身没有记录实际转换过程。                                                           |

### 可复现的现有入口

在隔离测试目录准备两个独立的合成定义及其对应交付文件和带 revision evidence 的渲染 JSON。两份定义均在 24.15 秒显示名为 `after` 的色块图层，输出目录须尚不存在。以下使用已构建的 CLI，未执行。

```sh
opencut review hd30.mp4 --definition hd30.video.ts --source-comparison --render-report hd30.render.json --timestamp 24.15 --source-clip after --output review-hd30 --json
opencut review uhd60.mp4 --definition uhd60.video.ts --source-comparison --render-report uhd60.render.json --timestamp 24.15 --source-clip after --output review-uhd60 --json
```

分别保存两份 JSON 和面板。先核对片段、资产、时间、映射状态和交付身份，再比较画面。24.15 秒在 30 fps 下位于两个帧时刻之间，在 60 fps 下对应第 1449 帧（从零开始）。应记录实际选中的帧和时间，不能假定两个版本取到了完全相同的动画状态。跨规格复用区域时要重新计算取景，不能仅按分辨率倍增坐标。

### 渲染采样的实际入口

`packages/core/src/video-render-plan.ts:31`、`packages/core/src/video-render-plan.ts:383` 在制定渲染计划时调用 `packages/core/src/render-source-sampling.ts:67` 的 `planCutSamples`。这是视频帧来源的取证入口。上面的两条 `review` 命令消费已有报告，不能代替对生成报告时选样逻辑的验证。时间对应、插帧来源与照片区域的空间对应应分别验收。

### 已有时间对应测试与验证边界

`tests/integration/cli-render-qa.native.spec.ts:1700–1747` 使用旧版报告和定义恢复证据，断言 `definitionEvidence.status` 为 `verified`，第 30 帧靠近切点。启用原生插帧时，样本关系为 `between-preview-frames-in-interpolated-shot`，否则为 `unverified`。原生插帧分支还检查结案候选包含 `.samples`。这组断言可复用来验证插帧来源的降级行为。

`tests/integration/cli-render-qa.native.spec.ts:1790–1905` 的 `export verification pairs 30 and 60 fps by time and detects unsampled clock and audio shifts` 使用合成灰色视频、白色色块和正弦波，验证 60 fps 交付帧与 30 fps 预览帧的配对。可在该合成夹具目录复核正常路径，输出目录须不存在。

```sh
opencut verify export delivery.mp4 --against approved.mp4 --audio-master approved.mp4 --expect-fps 60 --timestamps 0.1,0.5 --boundary-timestamps 0.5 --output cross-rate-review
```

预期交付帧与预览帧分别配对为 `[6,3]`、`[29,14]`、`[30,15]`。测试还改变未被抽样的第 17 帧时间戳，断言样本全部通过时，整体时间检查仍失败。区域分析应沿用这一证据边界，独立报告采样结果和全片时钟异常。该测试覆盖交付与预览的时间配对，尚未直接验证 `planCutSamples` 的全部分支、静态图逐帧逆映射或区域色差。

### 建议补充的最小能力

1. **先证明空间对应关系。** 在现有 `review --source-comparison` 接受可选的 `--roi x,y,width,height`。首次实现仅支持时间戳，区域使用交付帧可见画面的像素坐标，左上为原点，右、下边界不含。要求正面积且在帧内，拒绝越界并报告实际尺寸。指定区域即请求统计，无需另设 `--color-analysis`。复用现有时间证据、片段选择和报告指纹，按实际输出帧求值渲染使用的裁切、方向、像素宽高比、缩放、位置及动画。将区域逆映射到处理后和原始素材，输出各阶段多边形、有效像素数、覆盖率及失败原因。优先共用渲染器的变换求值，不另写近似排版算法。该入口的具体变换实现及对非线性处理的支持仍需核对。
2. **分别采样三个阶段。** 原始图、recipe 结果与交付解码帧使用相同的目标像素中心和明确的重采样方法。原始与处理后相同时标注共用来源。统计直接读取原始尺寸的解码结果，展示面板可另行缩放。存在透明混合、字幕、转场、遮挡、插帧来源不唯一或不可逆处理时，输出受影响范围及局限。只有能证明有效区域时才计算对应差异，否则保留单阶段统计并暂停归因。手工映射继续标为未验证。
3. **说明比较基准。** 对可识别的 SDR 输入，记录 ICC 身份、视频标签、解码器、实际采用的矩阵、范围、传递函数、原色、工作空间和转换实现版本。统一转换后报告归一化 RGB 均值、线性 Rec.709 相对亮度、约定为 sRGB 编码值的 HSV 饱和度，以及相同白点下逐像素 CIEDE2000 的中位数和第 95 百分位。黑色饱和度定义为零。分别列出原始到处理、处理到交付的变化。缺失配置、冲突标签、未实现的 HDR 映射或未证实的转换须列出假设或停止输出依赖这些条件的色差。避免把编码域的 Y′ 当作线性亮度。
4. **复用现有输出。** 在请求区域时附加 JSON 证据和带区域标记的原图、处理图、交付图及差异图。分列已测差异、可能解释和未确定事项，原有无区域调用保持兼容。对 Before 和 After 各执行一次，先比较各自的阶段差异，再解释两张原图之间的差异。不同拍摄条件下的跨图差异无法单独证明渲染故障。
5. **macOS 可选参考。** 仅在已有跨平台结果的基础上考虑 AVFoundation 与 Core Image 的独立采样，记录系统版本、请求和实际时间、像素格式、图像附件、工作与目标色彩空间、显示转换和 HDR 设置。无法取得时报告不可用，保留基础结果。该参考只能说明指定转换下的输出，无法还原客户手机、播放器、屏幕亮度或环境光。无需把 Swift 辅助程序变成所有平台的必装依赖。

## 二、项目结案

### 快照已提供的行为

`apps/cli/src/dependencies.ts:13–63` 已将 `closeout`、`renderReport`、参数、缓存目录与额外扫描路径传给依赖检查及执行器。结案必须同时提供渲染报告和计划或执行选项。`--dry-run` 只能伴随 `--apply-cleanup`，计划 ID 必须是 64 位小写十六进制，生成计划和应用计划互斥。检查直接输出 JSON，执行结果除 `applied` 和 `dry-run` 外会设置失败退出码。

`packages/core/src/video-dependencies.ts:688–843` 的判定顺序决定了应保留的项目边界。

| 分类             | 已有判定及代码位置                                                                                                                                                                                                                                       | 合成验收（未执行）                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 必须保留         | `packages/core/src/video-dependencies.ts:688–742`、`packages/core/src/video-dependencies.ts:778–790`，直接输入、交付文件、其他定义引用及旧构建保护优先。扫描范围内的工程依赖、交付和构建记录进入 `keep`。                                                | 将受保护输入放入外形合法的缓存目录，再加入第二个定义的回执，检查两种策略均不会将其列入候选。                 |
| 默认保护         | `packages/core/src/video-dependencies.ts:720–742`，非结案模式继续保护当前时间线、交付或渲染尝试引用的键。                                                                                                                                                | 对同一已交付合成定义生成普通与结案计划，比较 `keep` 原因及候选差集。                                         |
| 有条件的结案候选 | `packages/core/src/video-dependencies.ts:706–777`，要求归属完整、交付已验证、没有缺失输入、键进入 `rebuildableKeys`、存在完成记录、无暂存冲突且目录校验通过。                                                                                            | 对同一键逐项移除成功回执或交付证据、制造缺失输入及暂存目录，断言候选消失并检查具体原因。                     |
| 不确定           | `packages/core/src/video-dependencies.ts:738–790`、`packages/core/src/video-dependencies.ts:818–843`，无归属、依赖或回执不完整、格式冲突、未知目录内容及非受管文件分别保守处理。`verifiedCleanupFiles` 复用 `readMediaEntry`、指纹、链接数和目录白名单。 | 在合成缓存中增加未知文件、额外硬链接或不一致的格式记录，预期进入 `uncertain` 或受到更高优先级保护。          |
| 计划与容量       | `packages/core/src/video-dependencies.ts:790–817`，计划包含 `keep`、`eligible`、`uncertain`、`eligibleBytes`、回执诊断和结案证据。ID 散列覆盖定义路径、根目录、候选及可选结案证据。                                                                      | 改变候选身份后重新生成计划，检查旧 ID 不再可用。核对候选字节和，不能把移入回收站的逻辑大小当作立即可用空间。 |

### 现有清理验证入口

以下均为 `tests/integration/cli-render-qa.native.spec.ts` 中已存在的合成集成测试断言。行号对应本次快照，未执行。

| 位置                                                       | 已覆盖的行为                                                                                                                                                                                                                                                                                                          | 对结案设计的约束                                                                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/integration/cli-render-qa.native.spec.ts:4350–4458` | 两个定义产生共享键与专属键。测试给缓存添加合成 `.samples` 和对应摘要，断言普通计划仅列出一个候选，清单包含媒体、`result.json` 和样本。共享键以 `referenced-by-another-timeline` 保留，交付文件保留，未知目录以 `no-build-ownership-record` 进入 `uncertain`。检查前后回执内容一致。                                   | 可直接复用共享保护、文件清单和归属分类。测试中的样本记录为人工构造，真实原生插帧分支另见 `tests/integration/cli-render-qa.native.spec.ts:1700–1747`。              |
| `tests/integration/cli-render-qa.native.spec.ts:4459–4505` | 模拟第二次读取回执时摘要变化，媒体读取次数从一次增至两次，候选清空。新增未知文件、样本硬链接、符号链接、损坏样本或媒体均使候选消失。媒体变化后旧计划返回 `plan-changed`。                                                                                                                                             | 已覆盖计划阶段的重新核验。不能据此推断原生执行期间所有竞态均已测试。                                                                                               |
| `tests/integration/cli-render-qa.native.spec.ts:4510–4559` | 普通预演的 `removedBytes` 为零。持有 `.cleanup-v1.sqlite` 读事务时执行返回 `cache-in-use`，文件仍存在。释放后实际执行，移除字节等于计划字节，专属旧目录消失，活跃缓存、定义、输入、交付、报告及未知目录仍在。重新渲染全部命中缓存且输出指纹一致。                                                                     | 覆盖 `packages/core/src/video-dependencies.ts:934` 到 `native/kernels/src/cleanup.rs` 的普通移除成功路径及上层并发保护。无需另建租约或预演机制。                   |
| `tests/integration/cli-render-qa.native.spec.ts:4560–4591` | 结案计划的模式为 `project-closeout`，处置为 `trash`，仅专属活跃键入选，共享键保留，未知目录仍不确定。预演列出 `wouldMove`，移动量和永久释放量均为零。                                                                                                                                                                 | 已有显式结案策略及活跃缓存候选，新增工作应集中在重建条件证明。                                                                                                     |
| `tests/integration/cli-render-qa.native.spec.ts:4592–4670` | 无缓存引用的旧版完成回执可通过。旧回执直接引用专属目录中的 `result.json` 时，候选清空，诊断为 `protects-entries`，保留原因为 `referenced-by-legacy-build`。旧失败记录的缺失外部输入单独列出，预演保留诊断。                                                                                                           | 应区分历史记录的失效输入与本次重建必需的输入，避免一概放行或阻断。                                                                                                 |
| `tests/integration/cli-render-qa.native.spec.ts:4750–4788` | 移走当前输入后，候选清空并列出 `missingInputs`，旧计划执行返回 `plan-changed`，原目录仍在。其他工程的报告被拒绝，交付摘要错误时报告 `no-verified-delivery-for-this-timeline`。                                                                                                                                        | 已覆盖交付身份和当前输入的否定路径。工具版本、外部模型及授权可用性仍需单独证明。                                                                                   |
| `tests/integration/cli-render-qa.native.spec.ts:4789–4854` | Linux 使用隔离的 `XDG_DATA_HOME`，macOS 仅在 `OPENCUT_TEST_MACOS_TRASH=1` 时进入实际回收分支。断言移动字节等于候选字节，永久释放量为零，回收后的回执字节不变，Linux 另查 `.trashinfo`。从回收位置取回目录后确认媒体存在，原缓存路径消失，共享键及交付等仍存在。再次渲染时专属键为 `completed`，输出指纹与原交付一致。 | 覆盖 `trash_reviewed_cache_entry` 的条件性成功路径及该夹具的实际重建。该测试需要真正渲染，不能充当结案后的无重建完整性验证。macOS 分支使用用户回收站，本次未运行。 |

`native/kernels/src/cleanup.rs` 与 `native/kernels/src/cache_retention.rs` 未找到文件内的 `#[test]`。上述集成断言不能证明暂存后身份变化、逐文件操作部分失败、回滚冲突或容量回收排序已经得到独立覆盖。后文列出的故障注入属于建议补测项。

### 安全复核命令

仅在已有合成交付、回执与缓存的隔离目录执行。`PLAN_ID` 取自第二条命令返回的结案计划，所有步骤使用相同定义、参数及缓存路径。以下仅生成计划和预演。

```sh
opencut inspect dependencies edit.video.ts --cleanup-plan
opencut inspect dependencies edit.video.ts --cleanup-plan --closeout --render-report master.render.json
opencut inspect dependencies edit.video.ts --closeout --render-report master.render.json --apply-cleanup "$PLAN_ID" --dry-run
```

另测省略 `--render-report`、不带执行 ID 的 `--dry-run` 和过期 ID，分别检查用法错误或计划变化。`blocked` 为空也不代表所有目录均可处理，仍须逐项审阅 `keep`、`uncertain` 和诊断。现有入口足以完成策略选择及预演，无需另建清理命令。

### 回执的读取与保护

`packages/core/src/video-build.ts:689` 定义 `readCompileReceipts`，`packages/core/src/video-build.ts:801` 与 `packages/core/src/video-dependencies.ts:568` 都遍历其结果。依赖检查按缓存根读取记录，再按键汇总引用。上述普通计划与结案计划可用于对照同一个键的保护原因。验证共享保护时，两个合成定义必须使用同一缓存根且均已留下可识别的记录，否则无法验证跨工程引用分支。

### 缓存结果与工程回执的核对入口

`packages/core/src/video-media-cache.ts:245–336` 展示了单步 recipe 媒体回执的生成与发布过程。

1. `findMediaEntry` 先查已发布目录及可恢复的暂存结果。已验证的目标可以直接复用。需要修复时，存在无法确认归属的内容会阻止覆盖。
2. 缓存未命中时，在暂存区的 `attempt-*` 目录执行 `encode(output)`。从处理结果提取媒体元数据并去掉临时路径，检查必需的 beauty 报告，计算媒体长度与 SHA-256，同步媒体及可选的插帧样本文件。
3. `writeCheckpoint(join(attempt, 'result.json'), …)` 写入版本 1 的 `MediaReceipt`，包含 `key`、`bytes`、`sha256`、`metadata`、`metadataSha256`，按处理结果附加超分回退记录、beauty 报告及摘要、插帧样本长度及摘要。
4. 将已取得的指纹传给 `readMediaEntry` 复核暂存结果。失败时报告发布前产物发生变化。成功后 `publish` 将尝试目录改名为目标目录并同步父目录。`finally` 处理暂存内容并释放租约。

`packages/core/src/video-media-cache.ts:337–408` 的 `findMediaEntry` 提供只读查找，可识别写完回执但尚未发布的有效尝试目录，并检查其中只有允许的媒体产物。结案预检可复用这一读取能力，但必须区分暂存命中、正式发布和忽略缓存后仍可重建三种事实。

工程层由 `packages/core/src/video-processing.ts:419` 经 `recovery?.record(fields)` 报告步骤，再由下文 `packages/core/src/video-build.ts:302–414` 的 `compileCheckpoint` 将步骤合并写入 `compile.json`。`result.json` 证明缓存产物的内容身份，`compile.json` 关联定义、输入与步骤，`render-*.json` 关联交付和发布指纹。判定工程专属需要联合读取这些证据。

现有验证见 `tests/integration/cli-render-qa.native.spec.ts:4359–4458`、`tests/integration/cli-render-qa.native.spec.ts:4459–4505`、`tests/integration/cli-render-qa.native.spec.ts:4619–4640`、`tests/integration/cli-render-qa.native.spec.ts:4789–4854`。分别覆盖结果清单与摘要、回执或媒体变化、旧构建直接引用回执，以及移入回收站后回执保持一致和合成工程实际重建。尚未核实发布中断恢复与每个可选字段的独立测试。

### 还需证明的重建条件

- **逐键证据。** `packages/core/src/video-dependencies.ts:530–687`、`packages/core/src/video-dependencies.ts:692–704`、`packages/core/src/video-dependencies.ts:750–777` 的回执与候选可作为关联基础。当前候选主要返回路径、大小、归属、原因和文件身份。建议关联原始输入身份、按顺序排列的 recipe 步骤、上游键、处理器及版本、模型或其他外部资源指纹、生成参数和重建范围。优先引用已有记录，缺少证据时列出缺项。尚未核实 `compileVideoInput` 和各处理器是否已经完整验证这些条件，不能推断它们全部缺失。
- **模拟缓存缺失。** 在依赖分析中对整组候选按逻辑忽略缓存命中，递归验证每条重建路径最终可达保留输入。验证不能依赖同时计划移走的唯一副本。工具不可用、版本不兼容、外部服务或授权不可确认、不可复现的人工处理、循环依赖与未知共享范围均应阻断相应候选。只读预检不执行处理器或生成媒体。若新增资格证据参与决策，应纳入计划身份并在租约内重查。
- **共享引用边界。** `referencedBy` 反映已发现的回执。应报告扫描根、记录覆盖范围、未读取记录及实际路径别名。不能据此保证未登记的其他工程没有引用。无法确定项目专属时保留。额外扫描路径的具体覆盖范围仍需验证。
- **结案后核验。** 复用依赖检查和保存的计划证据，核对定义、原始输入、必需的处理素材、交付指纹、回执及外部依赖。区分预期缺失的可重建缓存与非预期缺失，列出下次渲染的重建步骤及失败原因。现有检查能否在缓存缺失时完全避免生成仍未验证。用模拟处理器计数和缓存目录前后快照验收，要求执行次数为零且无新缓存。该核验不能保证未来工具持续可用或重建结果逐字节一致。

## 三、实施顺序与独立验收

| 里程碑            | 合成案例                                                                                   | 通过条件                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 区域映射       | 同一坐标网格在竖屏 HD30 与 4K60 中分别裁切、旋转、缩放、移动，加入第二图层遮挡及人工映射。 | 对已知变换的中心与四角逐帧核对，明确像素中心和舍入规则，整数平移应精确匹配。遮挡与手工映射不能输出已验证的单源归因。原有比较输出兼容。                                      |
| P1 跨平台颜色证据 | 无损灰阶、饱和色块、已知亮度变化、ICC 缺失、范围标签冲突及有损编码。                       | 恒等无损路径的色差在数值误差内为零，已知变化方向正确。用独立标准色差样例核对算法。有损结果按编码配置记录基准和容差。转换不可确定时返回限制。JSON 与对照图引用相同帧及区域。 |
| P2 可选系统参考   | 在 macOS 上使用相同合成帧及指定目标空间，另在无该能力的平台运行。                          | 系统参考单列，包含实际帧时间及转换说明。不可用时基础统计仍可完成，不将平台差异认定为所有设备的差异。                                                                        |
| P3 结案资格和复核 | 本工程活跃键、跨工程共享键、缺失外部模型、未知文件、过期计划、租约冲突和多级 recipe。      | 普通计划保护不变。结案只接受已证明可重建的专属键，逐项可解释并准确汇总。模拟移走后预检不重建，缺失必要输入必须失败。预演无文件移动，冲突和证据变化阻断执行。                |

以上均为静态审计所得的验收方案，尚未核对现有测试覆盖率、实际解码后端的转换细节、系统显示结果或客户项目数据。OpenCut 负责提供可追溯的测量和文件保护证据。眉形审美、自动美化、客户感知归因、未登记工程的全局所有权保证及永久清空回收站均不属于本次能力范围。

## 现有验证入口与调用关系

以下位置来自静态检查，未执行测试。源码检索命令从仓库根目录运行，只用于复核调用关系，不代表运行时验收通过。

- **ICC 与渲染记录**。`tests/integration/cli-still-delivery.native.spec.ts:93–99`、`tests/integration/cli-still-delivery.native.spec.ts:157` 已检查 `probe` 的嵌入配置与无配置 JPEG，并断言渲染记录中的 `full.color.imageIcc.description` 为 `Display P3`。`packages/media/src/render.ts:730–732` 将 `readSource` 返回的流和 ICC 传入 `packages/media/src/picture-color.ts:27`、`packages/media/src/picture-color.ts:45–46` 的 `inspectPictureColor`。可用 `opencut probe second.jpg` 核对合成无配置 JPEG 的 `imageIcc.status`。上述断言证明元数据传递，尚不能证明像素转换正确。
- **渲染时间采样**。`apps/cli/src/video.ts:206` 传入 `sourceSamples`，`packages/core/src/video-render-plan.ts:77–84`、`packages/core/src/video-render-plan.ts:365`、`packages/core/src/video-render-plan.ts:383` 区分布尔选项和指定帧列表，并调用 `planCutSamples`。用 `rg -n 'sourceSamples|planCutSamples|pictureSampleWindow|sampleReport' apps/cli/src/video.ts packages/core/src/video-render-plan.ts packages/core/src/render-source-sampling.ts` 可复核入口、帧选择和插帧证据读取。不能将此视频路径直接用于照片空间逆映射。

## 构建身份与回执目录

`packages/core/src/video-build.ts:115–289` 的 `prepareVideoBuild` 收集定义及模块、非图形资产和文件字体，解析真实路径，复用或计算 SHA-256，并检查采集期间的文件身份。`locateBuild` 将定义路径、合成摘要、参数、预览状态和排序后的输入清单纳入构建 ID，特定 recipe 还会纳入交付或质量选项。回执目录为 `<cache>/.builds-v1/<build-id>/`。构建 ID 与单步 recipe 缓存键用途不同，两个定义可以拥有不同构建 ID 并引用同一缓存键。

在下文 A、B 合成工程共用的缓存根设置 `CACHE`，执行 `find "$CACHE/.builds-v1" -mindepth 2 -maxdepth 2 -name compile.json -print`。逐份核对目录名与 `id`、`definition`、`inputs`、`state` 和 `steps`，再以步骤的 `key` 关联缓存目录。`packages/core/src/video-build.ts:689–780` 的读取器区分当前、旧版和不可核验记录，并通过 `buildRetainsRecipeMedia` 检查渲染中的记录、无法解析的渲染记录，以及仍存在的交付或报告。`withRecipeCacheUse` 使用 `<cache>/.cleanup-v1.sqlite` 的读租约，与清理端的独占租约配合。

### 从编译到交付的回执写入链

`packages/core/src/video-build.ts:302–414` 的 `checkpointQualityCompilation` 对已有检查点沿用原始合成和输入指纹，重新定位构建，将 `record` 和源文件身份传入编译恢复上下文。`checkpointCompilation` 在 `withRecipeCacheUse` 内调用 `compileCheckpoint`，取得 `compile.sqlite` 租约后读取同一构建 ID 的旧步骤，以 `[assetId, step]` 为键合并。首次编译及每次阶段回调均排队调用 `writeCheckpoint` 写入 `compile.json`，状态为 `compiling`。复核输入身份成功后写入 `compiled` 和帧数，失败时尝试记录 `failed` 及错误，最后释放租约。中途留下的步骤不能单独证明构建完成。

`packages/core/src/video-build.ts:415–536` 的 `checkpointRender` 对有构建记录的视频进入 `renderCheckpoint`。按规范化输出路径的散列分别取得租约并写入 `render-<散列>.json`。先记录 `rendering` 和暂存路径，验证回调计算暂存文件长度与 SHA-256，同步后写入 `verified`。渲染返回并同步父目录后写入 `rendered`，有验证指纹时更新 `published`。失败时尝试保存 `failed`。`reconcilePublication` 用实际输出指纹核对发布中断时的待定记录。无构建记录的路径直接执行渲染，不能假定每次渲染都有回执。

`packages/core/src/video-build.ts:537–641` 的 `inspectBuildCheckpoint` 复核构建 ID、成功状态所需的帧数和租约，逐步调用 `findMediaEntry` 报告 `reusable`，并核对渲染回执文件名与绝对输出路径。复核时分别查看构建步骤、缓存实体和发布指纹，缓存可复用与缓存丢失后可重建是两个独立判断。

### 回执读取与共享保护的复核入口

`packages/core/src/video-build.ts:689` 定义 `readCompileReceipts`，`packages/core/src/video-build.ts:801` 和 `packages/core/src/video-dependencies.ts:568` 分别消费记录。核对共享保护时，应检查依赖计划实际读取的缓存根和回执，不能仅比较两个定义中的 recipe 文本。

在隔离目录准备共用同一缓存根、同一合成输入和处理参数的 `a.video.ts` 与 `b.video.ts`。先只生成 A 的成功构建及交付记录，保存第一条命令的结果。再完成 B 的构建，重复第一条并执行第二条。两次之间保持 A 的定义和交付不变。

```sh
opencut inspect dependencies a.video.ts --cleanup-plan --closeout --render-report a.render.json
opencut inspect dependencies b.video.ts --cleanup-plan
```

以同一个实际缓存键对照两份计划。若初始键符合结案条件，B 的有效引用出现后，A 的结案计划应将其移出 `eligible` 并说明其他定义的引用，B 的普通计划也应保护该键。若键不同或任一回执未被扫描，此实验没有验证共享保护。只生成计划，不执行清理。

## 已核实的底层能力

### ICC 与采样的验证入口

- `tests/integration/cli-still-delivery.native.spec.ts:93–99`、`tests/integration/cli-still-delivery.native.spec.ts:157` 已对带配置的合成图片检查 `imageIcc`，对第二张 JPEG 断言 `absent`，并在交付色彩记录中断言描述为 `Display P3`。可在同一隔离夹具目录执行 `opencut probe second.jpg` 核对缺失状态。`packages/media/src/render.ts:730–732` 将探测结果传给 `packages/media/src/picture-color.ts:27`、`packages/media/src/picture-color.ts:45–46` 的 `inspectPictureColor`。这条链路证明配置信息进入报告，不能证明执行了 ICC 像素转换。损坏配置与不支持格式的覆盖仍待核实。
- `packages/core/src/video-render-plan.ts:31`、`packages/core/src/video-render-plan.ts:383` 引入并调用 `planCutSamples`。核对时间采样时应从渲染计划进入，避免将 `review` 的静态图面板当作该函数的执行证据。

| 能力与代码位置                                                                                                                                                              | 可直接复用及证据边界                                                                                                                                                                                                                           | 合成验证方法（未执行）                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 静态图 ICC 检查，`packages/media/src/probe.ts:298` → `packages/media/src/native-kernels.ts:28` → `native/kernels/src/image_icc.rs` 的 `inspect_image_icc`、`read_image_icc` | JPEG、PNG、TIFF、WebP 可报告 `embedded`、`absent`，其他格式或读取失败分别报告 `unsupported-format`、`unreadable`。嵌入时可附长度与描述。描述解析失败仍可能是 `embedded`。这些字段不能证明渲染实际应用了配置文件，也不能把缺失配置等同于 sRGB。 | 对同一合成色块的带配置与无配置 PNG、可识别的非支持格式及损坏文件分别调用 `nativeKernels().inspectImageIcc(path)`，断言四种状态。另测存在配置但无描述。 |
| 视频时间采样，`packages/core/src/render-source-sampling.ts` 的 `planCutSamples`、`pictureSampleWindow`                                                                      | 片段输出帧区间两端向上取整，右端不含，输出帧回到合成帧向下取整。结合 MP4 帧索引、变速和 `pictureSampleFrames` 选样，复核输入身份。默认采切点附近，指定帧可定点取证。该路径设 `still: false`，不能据此认定已还原照片的空间坐标。                | 构造 30 fps 合成、60 fps 输出的短片，指定连续两帧和右端帧，核对合成帧重复及右端排除。替换索引对应文件应报输入变化。                                    |
| 插帧来源，`packages/core/src/render-source-sampling.ts` 的 `sampleReport`、`sample`                                                                                         | 只在插帧步骤匹配且位于末步时尝试读取样本记录，校验 32 MiB 上限、长度、SHA-256 与文件身份。保留 `pending-recipe`、`interpolation-provenance-unavailable` 等状态，避免把处理后帧当成唯一原帧。                                                   | 对合成插帧片段分别设置待生成、篡改样本、插帧后追加步骤，核对降级状态，不输出未经证实的原帧匹配。                                                       |
| 文件级清理，`native/kernels/src/cleanup.rs` 的 `reviewed_recipe`、`check_reviewed_entry`、`file_matches`                                                                    | 目录名须为 64 位十六进制，文件限规定的 `media.*`、`result.json` 和可选同名 `.samples`。复核目录项数、普通文件、单硬链接、长度和设备号、inode、修改与状态变更时间。文件形状合规只证明符合清理器要求，项目归属和重建资格须在上层确定。           | 在临时合成目录中分别添加未知文件、硬链接、符号链接或同长度替换文件，调用校验函数，断言拒绝。                                                           |
| 两种处置，`native/kernels/src/cleanup.rs` 的 `trash_reviewed_cache_entry`、`remove_reviewed_cache_entry`                                                                    | 回收站路径先复核再调用系统接口，macOS 与 Linux 有实现。永久移除先改名至同父目录下的暂存区，再复核并逐文件处理。失败尝试移回，可报告 `removed_bytes`、`error` 和 `retained_path`。逐文件执行可能部分成功，移入回收站也不保证立刻释放磁盘空间。  | 用合成目录和模拟文件系统故障覆盖暂存后复核失败、部分成功与移回冲突，断言保留路径及实际处理字节，禁止在客户目录验证。                                   |
| 独立容量回收，`native/kernels/src/cache_retention.rs` 的 `gather`、`trim`                                                                                                   | 调用方持有独占 SQLite 租约，按分配块计量并按修改时间、路径排序，识别的条目还包括 beauty 和暂存目录。该规则不提供结案所需的项目引用证明，不应直接扩大项目清理白名单。                                                                           | 对合成目录调用 `gather`，加入受管条目和含未知文件的条目，核对计量总数与受管候选集合的区别。                                                            |
