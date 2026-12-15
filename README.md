# media-quality-core

**媒体质量检测**

从本地媒体文件提取可复核的属性和完整性证据，让剪辑和发布工具复用检测结果。首轮覆盖视频、内含音轨与封面图片。

P0a 预发布版已实现本地媒体探测、抽样和逐流完整解码。无运行时 npm 依赖。

## 本地验证

需要 Node.js 24 和 PATH 中的 ffprobe、ffmpeg。回归用例使用 FFmpeg 7.1 的 lavfi、mpeg4、mpeg2video、AAC、PNG、MJPEG、libwebp 及旋转参数。工具由调用方提供。

- 有损 WebP 的 FULL 检查还需要同一份 FFmpeg 支持 libvpx 的 VP8 解码、image2pipe 和 subfile。
- 无损 WebP（VP8L）和带压缩透明层（ALPH）的 WebP 在 FULL 检查时需要支持 WebP 的 ImageMagick，默认命令为 `magick`。库调用可通过 `options.magick` 指定可信可执行文件路径。完整测试套件也需要此工具。视频、PNG、JPEG 和不含无损数据的 WebP 无此要求。
- 无法取得工具版本时报告 `WEBP_DECODER_UNAVAILABLE`，独立解码无法确认单帧和尺寸时报告 `WEBP_LOSSLESS_UNVERIFIED`。两种情况均为未完成。带奇数长度 VP8L 或压缩透明层的 WebP 还会用 framehash 复核像素。

```sh
npm ci
npm test
npm pack
node dist/cli.js "我的视频.mp4" FULL
```

CLI 标准输出为 Inspection/v1 JSON，模式为 PROBE、SAMPLE 或 FULL。退出码 0 表示请求的检测完成，1 表示未通过，2 表示参数有误，130 表示中断。探测和前缀抽样不能证明完整。

```js
import {createInspector, check} from './dist/index.js'

const pool = createInspector(16)
const report = await pool.inspect('我的视频.mp4', {mode:'FULL'})
console.log(check(report, {primary:0, requireAudio:true}))
```

检测对象为调用方可控的本地普通文件。每次请求用独立临时副本隔离解码，每个并发请求预留至少等于文件大小的临时空间，需复核填充字节的 WebP 预留两份，结束后清理。报告只含摘要和可用事实。默认逐进程超时 120 秒，长视频请显式设置 `timeoutMs`。SAMPLE 默认检查前 1000 毫秒，可指定 `sampleMs`。第二个参数可指定可信工具路径和流索引 `streams`，第三个参数为 AbortSignal。

解码时需要最终进度为 `progress=end`。错误诊断超出输出上限时停止该进程，不能据此判定完整。临时目录名称不会作为媒体损坏的依据。曾遇到解码工具输出异常或旧报告误判损坏时，建议用原文件重新检测。

同一实例仅在字节、配置和工具链一致时共享检测。缓存位于内存，命中仍须读取输入并核对工具版本。`check` 另行要求全文件覆盖，列出多余、缺失、未知及未覆盖的流。检测时支持常见 MOV/MP4、Matroska/WebM、AVI、MPEG-TS 和单图 PNG/JPEG/WebP。不接收播放列表。非方形像素或无法确定的旋转不推测显示尺寸。没有响度或静音判定。

## 核对视频与封面

`inspect` 只报告本次检测的完成情况。即使检测完整读出了两帧，也不能当作单帧封面。调用 `check` 时可指定 `role: 'COVER'` 或 `role: 'VIDEO'`。无论是否指定用途，识别为 PNG、JPEG、WebP 的输入都要满足单图条件。视频选作封面、单图选作视频、附图或多帧图片均不能作为该用途通过。通用视频检查仍允许多条已完整检查的画面流。

```js
const cover = await pool.inspect('封面.png')
const result = check(cover, {role: 'COVER', primary: 0, geometry: 'ENCODED', maxWidth: 1080, maxHeight: 1920})
if (result.state !== 'ALLOW') console.log(result.issues)
```

- 若调用方已有选定文件的摘要与长度，传入 `expected: {sha256, byteLength}` 做绑定核对。旧报告不能替另一份文件判定损坏或超限。没有 `expected` 时只检查本报告。复制和最终回读各自检查读取前后，还会跨两次读取核对文件身份、大小及时间戳。两次读取之间换入相同内容的文件，或改写后恢复原内容，只要观察到身份或时间戳变化，也会返回 `INPUT_CHANGED`。检测到文件替换、最终回读失败或检测取消时，保留已观测的事实，但不据此判定当前文件超限。报告不能保证调用方在检测结束后再次打开的路径仍指向原内容。
- 完整报告按流编号逐一核对清单、检测行、解码帧数与区间。检查不全或证据冲突时返回 `UNRESOLVED`。已确认损坏或有明确约束不符合时返回 `BLOCK`。使用方应只接受 `ALLOW`。探测和抽样完成都不足以通过。
- 尺寸上限应为正安全整数，须指定 `primary` 及 `geometry`。零或无效的上限无法判定该轴是否超限，另一轴独立判断。显示尺寸要求方形像素和可确认的直角变换。缺少 `displayTransformVerified` 时，使用显示尺寸前需要重新检测。时长上限使用秒的整数分数，例如 `duration: {basis: 'PRIMARY_VIDEO', numerator: '5', denominator: '2'}` 表示不超过 2.5 秒。主画面须匹配指定流和输入时间基，`CONTAINER` 只用容器时长。
- 视频 FULL 会用 ffprobe 额外逐帧复核所选非附图画面流，长片检测耗时会增加。流中途改变宽度时，宽度记为未知，稳定的高度仍可用。像素宽高比变化或逐帧变换冲突时，显示尺寸未知。需要尺寸的调用方应将实际限制传给 `check`。视频旧报告缺少与解码帧数匹配的 `geometryFrames` 时，尺寸检查返回 `FRAME_GEOMETRY_RECHECK_REQUIRED`，请对原文件重新执行 FULL。
- 单张图片完整检测会核对 PNG 数据块、压缩流、行过滤器和调色板索引，JPEG 标记、量化表、哈夫曼表及顺序式或渐进式扫描，以及 WebP 数据块、透明层与画布。对有损 WebP 另取 VP8 数据复核，无法确认解码结果时返回 `WEBP_VP8_UNVERIFIED`。无法排除填充字节影响像素时返回 `WEBP_PADDING_UNVERIFIED`。无法确认完整时不放行。可正常显示但未传完全部频段或精度的渐进式 JPEG 也可能需要复核。检测不能证明像素从未改变。
- 图片完整检查会比对探测值和未经自动旋转的解码尺寸，并检查 PNG 的灰度或 RGB 透明色是否在位深范围内。EXIF 旋转只应用一次，不改编码宽高。镜像、方向冲突或方向不明时，显示尺寸保持未知。平台使用编码尺寸时仍可独立判定。
- 封面显示尺寸还需要像素比例证据。FULL 核对探测值、解码输出和 PNG 的 pHYs 或 JPEG 的 JFIF 密度声明。比例记录冲突、重复、无效或无法确认时，显示尺寸未知，编码宽高仍可独立使用。只核对编码尺寸的平台不受此变化影响。
- 图片中的 EXIF 重复、格式与容器不符、主目录截断，或在 JPEG 首次扫描、PNG 首个 IDAT 之后才出现时，读取方可能采用不同的方向。此时保留编码尺寸，显示尺寸标为未知。例如一张 320×240 图片在末尾声明旋转 90°，不能凭它判定显示宽度是否超过 250 像素。
- 单图完整性检查通过后，只有判断 `DISPLAY` 尺寸上限时才要求 `imageAspectChecked` 和当前的 `imageDisplayVersion`。遇到 `IMAGE_ASPECT_RECHECK_REQUIRED` 或 `IMAGE_DISPLAY_RECHECK_REQUIRED` 请用原图重新执行 FULL。已执行检查仍无法确认尺寸时返回 `DIMENSION_UNKNOWN`。这些显示检查不影响 `ENCODED` 限制。
- FULL 还检查 MP4/MOV 系列顶层数据块和 AVI 外层长度。内嵌单帧附图独立记录解码结果。带附图的文件交付检查返回 `UNRESOLVED`，请核对轨道并单独选择封面。
- 复用历史报告时先运行 `check`。单图检查类型和 `imageCheckVersion` 按格式匹配。PNG 沿用第 6 版，WebP 沿用第 7 版，JPEG 需要第 8 版。旧 JPEG 报告请用原图重新执行 FULL，确保未被当前画面使用的哈夫曼表符号也已经检查。WebP 还须有 `webpLosslessPayload`，有无损数据时须保留 `tools.magick`。MP4/MOV 系列和 AVI 还需匹配的 `containerIntegrity`。遇到 `IMAGE_RECHECK_REQUIRED` 或 `CONTAINER_RECHECK_REQUIRED`，请用原文件重新执行 FULL。不要手工补写版本。绑定、覆盖、完整性或用途不满足交付前提时，不再依据该报告判定尺寸、时长超限或需要的音轨缺失。
- 只有 `SAMPLE` 接受 `sampleMs`。显式传入无效模式、空流列表或非数组流选择会抛出 `RangeError('INVALID_OPTIONS')`。取消时保留此前观测到的流证据，返回的报告均与缓存和其他订阅隔离。

## 职责范围

按通用条件检查媒体事实。各平台的限制、发布策略和自动修复由调用方或其他组件负责。向预演或规格组件传入历史报告之前，对照待用文件的摘要、字节长度、用途及实际限制调用当前版本的 `check`。下游可以理解 `Inspection/v1` 的通用字段，但未必知道哪个版本的图片检查已经过期。

## 首个验收场景

对一份头部可读、尾部损坏的样片分别执行元数据探测和解码检查。报告须区分已检查的范围，不能用探测成功代替全片验证。

## 设计文档

| 文档 | 关注点 |
| --- | --- |
| [需求](docs/REQUIREMENTS.md) | 检测覆盖度与失败信号 |
| [架构](docs/ARCHITECTURE.md) | 探测、解码、缓存与进程管理 |
| [实施方案](docs/IMPLEMENTATION.md) | 样片构造、命令行与异常验证 |
