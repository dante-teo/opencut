# 成片区域色彩诊断设计

**状态为设计提案。** 现有能力见[代码审计](./AGENT-COLOR-CLOSEOUT-AUDIT.zh-CN.md)。下文新增选项、输出和数值均为拟议契约及合成示例，尚未实现。优先解决 Agent 能否复现同一画面区域、能否定位变化发生在哪一段这两个问题。

## 1. 复用现有入口

`apps/cli/src/revision.ts` 的 `runSourceComparison` 已处理定义、渲染报告、片段选择、时间及输出。`packages/core/src/video-source-review.ts` 的 `reviewSourcePicture` 已核对交付指纹、`pictureKey`、源文件身份、帧率和片段范围，并取得原始素材、处理后路径、recipe 和取景信息。保留这些检查、现有面板、JSON、HTML 及输出目录的暂存发布机制。

`packages/media/src/picture-color.ts` 的 `inspectPictureColor` 已区分流标签、`workingInputMatrix`、`imageIcc` 和 `stillColorHandling`。当前静态图路径会提示未应用嵌入 ICC，并可能按 `assumed-bt709-rgb` 解释。`pictureColor` 指定 BT.709、电视范围和居中色度。保留这些声明与诊断，另核对实际解码和转换参数。仅凭输出标签无法证明转换过程。现有视频比较面板经过临时编码，禁止从这些面板反推测量值。

### 最小调用

```sh
opencut review uhd60.mp4 --definition uhd60.video.ts --render-report uhd60.render.json --source-comparison --timestamp 24.15 --source-clip after --roi 320,820,900,240 --output review-after-uhd --json
```

只增加 `--roi x,y,width,height` 即启用区域诊断。无需独立命令或 `--color-analysis`。可选增强增加 `--display-reference apple`。省略 ROI 时保持原有行为和结果结构。首版要求 `--source-comparison` 和单个 `--timestamp`，沿用原有报告或显式 `--source-mapping`、输出目录及片段消歧规则。普通比较若生成一段面板，区域诊断仅分析所选起始帧，明确列出该帧。错误组合、重复 ROI、非安全整数、负坐标、非正尺寸、越界和多片段歧义沿用 CLI 用法错误，禁止静默裁切。显示参考需要 ROI。

坐标基于交付解码后按旋转及像素宽高比校正的显示栅格，左上角为原点，向右和向下递增，矩形为左闭右开、上闭下开。返回栅格尺寸及编码栅格至显示栅格的变换。首版仅支持可确定该栅格的交付。Agent 对 Before、After 的眉部和皮肤分别调用，使用独立输出目录，保存各自的片段 ID、素材指纹和区域。不同照片之间由编辑者指定语义对应区域，CLI 不推断人体部位或拍摄条件。

## 2. 时间与空间对应

1. 沿用现有项目帧选择逻辑，保存请求时间、项目帧、交付帧、帧率有理数及时间映射依据。保留当前零起点、项目同帧率及范围检查。按呈现顺序解码目标帧，记录实际 PTS、time base、帧持续时间和解码器版本。关键帧 seek 后继续解码到目标，不能直接采用 seek 落点。用有理数核对预期帧时刻与实际 PTS，允许容器时间基舍入至半个 tick，时间基不足以区分相邻帧、重复或缺失 PTS 时停止已验证对应。项目动画按该交付帧对应的项目帧时刻求值。人工映射使用两端帧偏移且始终标为 `unverified`。
2. 从 `resolveRender()` 取得目标 shot、处理后媒体和完整可见层栈。在渲染计划或实际合成器处复用同一帧变换求值结果，包含片段局部时间、关键帧 easing、曲线、位置、缩放、旋转、锚点、透明度、父级变换、取景、裁切及最终输出缩放。`keyframes.ts` 的 schema 只验证输入，不能代替渲染求值器。记录实际变换顺序、有效裁切多边形、滤镜核和边界规则。渲染记录缺少逐帧变换时，仅允许在身份匹配且求值路径可重放时重算，并标明来源。
3. 对每个交付像素中心 `(x+0.5,y+0.5)`，逆向穿过输出变换和图层变换得到处理后坐标，再逆向穿过有证据的 recipe 几何步骤、方向及像素宽高比变换，取得原始坐标。若 `D = M × P`、`P = R × O`，则 `P = inverse(M) × D`、`O = inverse(R) × P`，使用齐次坐标。裁切作为有效域单独求交。旋转后保留多边形与逐像素对应，禁止按外接矩形取平均。中间坐标保留浮点精度，只在采样时执行渲染器的舍入与重采样规则。缩小时匹配整个滤波支撑域，不能用单点代替面积。不可逆步骤、未知形变或未知重采样路径分别限制受影响的阶段。
4. 静态图使用对应帧的取景。视频额外复用 `planCutSamples`、`originalRecipeBounds`、变速与插帧记录，保存源帧 PTS、邻帧和权重。仅有平均速率时无法证明非线性变速对应。缺少插帧生成依据时，保留可验证的处理后至交付比较，原始单帧对应为空。
5. 在合成器取得目标贡献和上层覆盖掩码，纳入透明通道、遮罩、字幕、图形、转场、混合模式和滤镜邻域。仅目标完全不透明、上层无贡献、普通覆盖且所有采样支撑均有效的像素进入单源统计。分类计数按越界、未知、遮挡、混合、有效的互斥优先级计算。无法取得掩码时保守排除可能重叠区域。分别报告总数、各原因数量、有效比例及掩码路径。部分覆盖标 `partial`，零有效像素标 `unavailable`，不以零填充指标。混合区域可展示交付画面，禁止给出单源归因。
6. 用统一有效掩码计算三方统计。仅能比较两方时另列该对的掩码和样本量。原有 `mapping.status` 保留时间与身份含义，新增 `spatial.status` 和各比较的 `status`。手工映射、身份变化或无法重放的变换不能升级为已验证的单源差异。源文件或交付在分析期间变化时沿用硬失败并放弃暂存结果。

HD30 和竖屏 4K60 分别读取自己的报告和实帧。24.15 秒在 30 fps 时落在两个帧时刻之间，在 60 fps 时可对应第 1449 帧。先将已选区域还原到原始素材，再用另一个版本的实际帧变换正向投影，报告两次帧时间差和共同有效域。素材身份不一致、投影不可用或该部位已经移出画面时不做跨版本直接比较。禁止直接倍增坐标。

## 3. 跨平台测量基准

### 三个独立取样点

- `original` 读取定义指向的原始媒体，以相同取景和采样支撑投影到交付栅格，保留原始色彩声明。
- `processed` 读取 `shot.path` 对应的实际 recipe 结果并重放目标图层在项目中的调色、滤镜和几何处理，取合成编码前的无损像素。记录 recipe 键、处理素材身份、效果参数摘要及实际取样点。没有 recipe 时明确说明复用原始输入，仍须检查时间线效果。若只能取得处理资产而无法重放后续效果，单列 `processedAsset`，不得冒充编码前结果。
- `delivery` 直接从交付 MP4 解码实际帧，保留原生像素格式、位深和标签，显式执行色度重建、范围展开、矩阵与传递函数转换。避免播放器截图、缩略图、临时 MP4 和显示用 PNG 参与计算。

记录每阶段的流索引、文件指纹、像素格式、位深、ICC 状态及可取得的描述和摘要、色彩空间原色、白点、传递函数、矩阵、范围、色度位置、HDR 提示。对每个字段分别保存 `declared`、`effective` 和依据，如文件、渲染记录、解码器、明确假设或未知。转换链按顺序记录操作、输入输出空间、实现和版本、参数、裁剪及色域映射。原始声明、项目实际解释、诊断归一化互相独立。

首版基准为 SDR 线性 BT.709 RGB、D65、相对白为 1、全范围浮点。YUV 按有效范围和矩阵恢复非线性 RGB，再按对应传递函数逆变换，必要时转换原色。RGB 静态图有可验证 ICC 时，通过经过验证的色彩管理实现用相对色度意图转换至基准，记录 ICC 连接空间和白点适配。现有项目若忽略 ICC，另给出按项目假设解释原图的控制样本，将配置解释差异与处理差异分开。禁止给已经转换的缓冲区再次套用 ICC。

缺失或冲突标签必须保留原值及实际回退依据。只有假设时给出 `conditional` 统计，显式列出假设，不能宣称颜色已准确还原。无法确定必要参数、ICC 无法解析且无可验证替代路径、HDR 或未支持广色域时，相关标准化比较为 `unavailable`，说明缺项，保留探测和几何证据。沿用已有渲染拒绝策略，不为诊断改写素材或强行色调映射。

### 指标与方向

同一有效像素集合上逐像素计算，最后汇总。统计值使用未舍入浮点，显示时才舍入。

- `meanLinearRgb` 为线性 RGB 三通道均值。`meanY` 为相对亮度均值，逐像素 `Y = 0.2126R + 0.7152G + 0.0722B`。不将其解释为设备亮度或曝光档位。
- `meanSaturation` 使用基准 RGB 经 sRGB 编码后的 HSV 饱和度均值，`max=0` 时为 0，否则为 `(max-min)/max`。记录用于该指标的范围裁剪数量。近黑区域同时提示饱和度不稳定。
- 由线性 RGB 转 XYZ，再按同一 D65 参考白转 CIELAB。逐对应像素计算 CIEDE2000，`kL=kC=kH=1`，报告均值、中位数和 P95，分位数用排序后的最近秩。综合色差无方向，另报后阶段减前阶段的 `deltaY`、`deltaRgb`、`deltaSaturation` 和 `deltaLStar`。禁止仅对两组平均色计算综合色差。
- 分别报告原始至处理后、处理后至交付、原始至交付。若没有完整合成前参照，即使后两者有差异，也只能定位到其间的处理链。编码、色度子采样、滤镜和解码各自的贡献须由单因素控制实验支持。

## 4. Agent 输出与人类对照图

在原有结果下可选增加 `colorAnalysis`。下例是一个无损合成中性灰块，原始及处理后线性值为 0.125，交付为 0.216，所有像素相同。示例省略文件指纹、完整转换链和其他已有字段，路径相对于本次输出目录。示例中的色差按 D65 Lab 的中性灰公式计算并四舍五入。

```json
{
  "colorAnalysis": {
    "version": 1,
    "status": "verified",
    "clipId": "after",
    "frame": {
      "requestedSeconds": 24.15,
      "projectFrame": 1449,
      "deliveryFrame": 1449,
      "frameRate": [60, 1],
      "pts": 2173500,
      "timeBase": [1, 90000],
      "actualSeconds": 24.15
    },
    "spatial": {
      "status": "verified",
      "displaySize": [2160, 3840],
      "roi": [320, 820, 900, 240],
      "processedToDelivery": [[2, 0, 120], [0, 2, 420], [0, 0, 1]],
      "originalToProcessed": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
      "originalPolygon": [[100, 200], [550, 200], [550, 320], [100, 320]],
      "pixels": {"total": 216000, "valid": 216000, "outside": 0, "unknown": 0, "occluded": 0, "mixed": 0},
      "coverage": 1
    },
    "basis": {"primaries": "bt709", "white": "D65", "transfer": "linear", "range": "full", "saturation": "HSV-sRGB", "difference": "CIEDE2000"},
    "stages": {
      "original": {
        "icc": {"status": "embedded", "description": "sRGB"},
        "declared": {"primaries": "bt709", "transfer": "srgb", "matrix": "rgb", "range": "full"},
        "path": ["ICC relative colorimetric", "linear BT.709 D65"],
        "meanLinearRgb": [0.125, 0.125, 0.125], "meanY": 0.125, "meanSaturation": 0
      },
      "processed": {
        "icc": {"status": "not-applicable"},
        "declared": {"primaries": "bt709", "transfer": "linear", "matrix": "rgb", "range": "full"},
        "path": ["pre-encode float buffer", "identity"],
        "meanLinearRgb": [0.125, 0.125, 0.125], "meanY": 0.125, "meanSaturation": 0
      },
      "delivery": {
        "icc": {"status": "not-applicable"},
        "declared": {"primaries": "bt709", "transfer": "bt709", "matrix": "bt709", "range": "tv"},
        "path": ["decode", "expand tv", "inverse BT.709 matrix", "inverse BT.709 transfer"],
        "meanLinearRgb": [0.216, 0.216, 0.216], "meanY": 0.216, "meanSaturation": 0
      }
    },
    "comparisons": [
      {"from": "original", "to": "processed", "status": "verified", "count": 216000, "deltaY": 0, "deltaRgb": [0, 0, 0], "deltaSaturation": 0, "deltaLStar": 0, "deltaE00": {"mean": 0, "median": 0, "p95": 0}},
      {"from": "processed", "to": "delivery", "status": "verified", "count": 216000, "deltaY": 0.091, "deltaRgb": [0.091, 0.091, 0.091], "deltaSaturation": 0, "deltaLStar": 11.6, "deltaE00": {"mean": 11.43, "median": 11.43, "p95": 11.43}},
      {"from": "original", "to": "delivery", "status": "verified", "count": 216000, "deltaY": 0.091, "deltaRgb": [0.091, 0.091, 0.091], "deltaSaturation": 0, "deltaLStar": 11.6, "deltaE00": {"mean": 11.43, "median": 11.43, "p95": 11.43}}
    ],
    "displayReference": {"status": "not-requested"},
    "observations": ["共同有效区域的处理后至交付相对亮度增加 0.091。"],
    "hypotheses": [{"cause": "范围解释差异", "test": "固定像素，分别验证范围展开参数及渲染记录。"}],
    "unknowns": ["尚未隔离编码和解码各自的贡献。", "无法推断客户设备显示。"],
    "artifacts": {"comparison": "color/comparison.png", "mask": "color/valid.png", "difference": "color/delta-e.png"}
  }
}
```

`observations` 只写测量范围、样本量和方向。`hypotheses` 给出依据及可证伪的下一步。`unknowns` 指明缺失材料和无法隔离的环节。条件统计或覆盖不足时在对应结果附上机器可读的原因码和限制，未计算的数值为 `null`。原图之间已有差异只能说明差异在源文件中可见，不能凭像素推断照明、肤质、拍摄设置或审美。报告不输出美化建议或责任判定。

`comparison.png` 首行展示交付全帧及 ROI、原图及映射多边形，次行按同一栅格等比例展示原始、处理后、交付和可用的系统参考。用斜线标出排除像素，附实际时间、片段、有效率和色彩基准。对照图统一显式转换至带 sRGB 配置的 PNG，说明显示裁剪。`valid.png` 保留与 ROI 同尺寸的分类掩码及枚举图例。`delta-e.png` 使用固定 0 至 10 的色差图例并标明超限颜色，缺失值透明。HTML 引用这些本地文件，JSON 引用同一批产物及其身份，不向浏览器授予源文件读取权限。

## 5. 独立可选的 macOS 参考

仅显式请求时启用。由独立适配器接收已经核验的交付文件、目标 PTS、显示变换和 ROI。使用 AVFoundation 按呈现时间读取样本，检查 `CMSampleBuffer` 时间及像素缓冲区的色彩附件。用 Core Image 明确指定输入解释、线性工作空间和固定 sRGB SDR 输出空间，将系统转换后的浮点参考重新归一到共同基准，单列与直接解码的比较。保存 macOS 版本、实际像素格式、附件、工作与目标空间、渲染后端、色调映射状态及已知转换步骤。系统内部不可见步骤标为未知。

该路径模拟指定的 Apple 色彩管理转换，未测量物理屏幕，也无法复现任意播放器、亮度设置、环境光、True Tone 或其他手机的效果。禁止将参考结果写回跨平台基准或自动替换主解码结果。

平台不支持、组件缺失、解码失败、时间不匹配和无法确定目标空间时分别返回 `unsupported-platform`、`missing-component`、`decode-failed`、`pts-mismatch`、`unknown-transform`，`displayReference.status` 为 `unavailable`，附原因及空指标。基础诊断成功时保持成功退出、完整产物和相同主比较值。缺少可选能力时不安装工具、不联网。取消和文件身份变化仍遵循主流程的失败规则。

## 6. 实施顺序与合成验收

所有测试使用独立生成的色卡、坐标网格、定义和交付。以下阈值为工程验收目标，不代表肉眼可见阈值或客户交付承诺。

| 阶段 | 独立交付 | 合成验证与通过条件 |
| --- | --- | --- |
| P0 身份和区域 | CLI 参数、实帧记录、逐帧变换、覆盖掩码与定位图 | 分别生成 1080×1920 30 fps 和 2160×3840 60 fps，覆盖 24.15 秒、首尾帧、切点两侧和关键帧之间。整数平移像素中心精确，浮点正逆往返误差不超过 0.01 个交付像素，网格实测标记中心偏差不超过 0.5 个交付像素。对旋转、非方形像素、动态裁切、缩放、锚点和缓动逐帧核对四角及中心。解码 PTS 满足半 tick 规则。错误版本、手工映射、不可逆变换均不能输出已验证的单源结论。 |
| P0 覆盖边界 | 有效域与原因计数 | 整数边界的半幅不透明覆盖应精确排除 50%，全遮挡有效数为零。半透明层、字幕、转场和混合模式的已知受影响像素不得进入单源统计。抗锯齿边缘按滤镜支撑保守排除，对照独立生成的掩码检查无误纳。所有分类之和等于 ROI 面积。 |
| P1 数值内核 | 共用基准、三阶段统计和逐像素色差 | 浮点无损恒等灰阶与彩色色块每通道及 Y 绝对误差不超过 0.000001，最大 ΔE00 不超过 0.0001。独立 Lab 标准样例 `[50,2.6772,-79.7751]` 与 `[50,0,-82.7485]` 的 ΔE00 为 2.0425，误差不超过 0.0001。中性灰从 0.125 提升至 0.216 时 ΔY 为 0.091、ΔL* 为 11.6，容差分别为 0.000001 和 0.0001。额外注入仅红通道增加 0.05 的色偏，检查方向、ΔY 为 0.01063 和变化所在阶段。互换两块等面积颜色时平均 RGB 不变但平均色差必须大于零。 |
| P1 媒体与输出 | 实际解码、ICC 控制组、JSON、PNG 和 HTML | 生成嵌入 sRGB、Display P3、无 ICC、损坏 ICC、缺失矩阵、范围冲突及 HDR 提示的样本。检查声明、假设和转换路径分离。对固定编码器版本、参数与 8 位 BT.709 4:2:0 平坦色块，在距离边界至少 8 像素的内部，与独立参考解码比较，逐通道非线性码值误差不超过 2/255，平均 ΔE00 不超过 1、P95 不超过 2。超限保存实际结果并定位失败，其他编码配置需单独校准。两种规格分别核对面板、掩码、JSON 的帧与区域一致。默认调用快照保持兼容。 |
| P2 系统参考 | 独立 macOS 适配器与降级契约 | 同一合成帧在固定系统、后端和 sRGB 目标下重复运行，匹配 PTS，平坦块重复测量平均 ΔE00 不超过 0.1。与直接解码的差异按实记录，不要求两条路径相等。模拟非 macOS、缺组件、解码异常、PTS 偏移和未知转换，主统计与关闭参考时逐项相同，输出可读原因且不生成伪参考图。 |

每阶段先交付可单独验证的证据。P0 无法证明的对应关系不得被 P1 的数值精度掩盖。P2 不阻塞跨平台版本。色彩诊断无需变更依赖清理策略、项目定义格式或 Live Preview 权限。
