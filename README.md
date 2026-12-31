# media-quality-core

**媒体质量检测**

从本地媒体文件提取可复核的属性和完整性证据，让剪辑和发布工具复用检测结果。首轮覆盖视频、内含音轨与封面图片。

0.1.0-alpha.17 支持本地媒体探测、抽样、逐流完整解码和离线证据验证。无运行时 npm 依赖。

## 大文件复测

完成下方安装后执行 `npm run test:capacity`。脚本按 16、64、256 MiB 三档生成带 AAC 音轨的 1280 × 720 MPEG-4 视频，每档实际大小须落在上限前 1 MiB 内。逐档比较独立读取的字节数、摘要与 FULL 检测结果，要求无活动任务或订阅。另生成两张封面。未使用真实作品，结果不代表生产素材的耗时。

默认清理样片。需要联测桌面端时，运行 `npm run test:capacity -- --keep` 并取最后一行的目录名。复测完成后可移除该临时目录。确保磁盘可同时容纳输入、检测副本和工作台的导出与草稿。

## 本地验证

需要 Node.js 24 和 PATH 中的 ffprobe、ffmpeg。回归用例使用 FFmpeg 7.1 的 lavfi、mpeg4、mpeg2video、AAC、PNG、MJPEG、libwebp 及旋转参数。工具由调用方提供。

- 有损 WebP 的 FULL 检查还需要同一份 FFmpeg 支持 libvpx 的 VP8 解码、image2pipe 和 subfile。
- 无损 WebP（VP8L）和带压缩透明层（ALPH）的 WebP 在 FULL 检查时需要支持 WebP 的 ImageMagick，默认命令为 `magick`。库调用可通过 `options.magick` 指定可信可执行文件路径。完整测试套件也需要此工具。视频、PNG、JPEG 和不含无损数据的 WebP 无此要求。
- 需要 ImageMagick 但无法启动时报告 `WEBP_DECODER_UNAVAILABLE`，独立解码无法确认单帧和尺寸时报告 `WEBP_LOSSLESS_UNVERIFIED`。两种情况均为未完成。带奇数长度 VP8L 或压缩透明层的 WebP 还会用 framehash 复核像素。

```sh
npm ci
npm test
npm run test:pack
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

## 在另一进程复核检测证据

在检测端执行 FULL，将 `Inspection/v1` 原件连同其可信来源保存。消费端只需 Node.js 24。使用独立记录的文件身份、主流索引及用途调用 `validateEvidence`，不需要本地安装解码工具。

```js
import { evidenceContract, validateEvidence } from '@kongbu0621/media-quality-core/evidence'

export function reviewCover(report, selected) {
  if (evidenceContract !== 'MediaEvidence/v1') throw Error('请核对检测包版本')
  const { primary, sha256, byteLength } = selected
  const result = validateEvidence(report, {
    role: 'COVER', primary, expected: { sha256, byteLength }
  })
  if (result.state !== 'ALLOW') return result.issues
  return []
}
```

公开子路径和包根导出同一组接口。包根另有文件检查功能。仅复核 JSON 时使用子路径，避免加载文件和子进程模块。

| 入口 | 适用问题 |
|---|---|
| `inspect` | 对当前输入实际执行哪些检测，覆盖哪些流 |
| `check` | 一份报告是否满足给定的通用要求，如音轨和编码尺寸限制 |
| `validateEvidence` | 在指定用途下能否整体复用报告中的文件、覆盖、时间和几何事实 |
| `isEvidenceEnvelope` | 旧记录是否使用已知字段集合。只用于读取前的结构检查，不能据此复用检测结论 |

`validateEvidence(report, { role, primary, expected })` 接收未知报告并同步返回 `{ state, issues }`，每个问题包含 `code` 与 `path`。本版还会返回逐项 `state`，早期结果可能缺少它。整份报告为 `BLOCK` 时，仍须分别展示明确损坏和未能核实的项目。用途必须是 `VIDEO` 或 `COVER`，主流编号以原清单为准。文件摘要必须是小写十六进制 SHA-256，字节数为正安全整数。复用缓存时可在 `expected` 中另传独立保存的 `configDigest`、`toolchainDigest`。发现变化时重新检测。

- 仅接受 `ALLOW`。与选定文件相符且已确认损坏时返回 `BLOCK`。损坏结论同样要求当前检查器、有效的工具和配置绑定及一致的失败原因。证据不足、输入变动、版本不兼容或报告矛盾时返回 `UNRESOLVED`。完整检查仍可能有未知显示尺寸，遇到具体限制时继续判定该轴。
- 旧报告可保留用于追溯。旧检查器、缺少检测上下文绑定、缺少某个画面流的逐帧检查或缺少单图方向依据时，重新运行当前检查器的 FULL。保持旧记录原样。原有 `check` 仍能独立检查较窄的条件。
- 唯一开放的扩展是可选顶层 `diagnostics` 字符串字典。内容仅供诊断，不改变测量值或判定。其他未知字段和未识别的关键值不能作为通过依据。
- 必须由可信检查器提供原件。上下文摘要只校验记录的一致性，不能认证来源。重新使用路径前还要核对实际字节。使用方建立批准记录时应覆盖整份报告，包含可选诊断。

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

按通用条件检查媒体事实。各平台的限制、发布策略和自动修复由调用方或其他组件负责。整体复用历史报告时，调用当前版本的 `validateEvidence`。检测算法版本由本包维护。消费方按需调用 `check` 处理其他通用约束。

## 首个验收场景

对一份头部可读、尾部损坏的样片分别执行元数据探测和解码检查。报告须区分已检查的范围，不能用探测成功代替全片验证。

## 设计文档

| 文档 | 关注点 |
| --- | --- |
| [需求](docs/REQUIREMENTS.md) | 检测覆盖度与失败信号 |
| [架构](docs/ARCHITECTURE.md) | 探测、解码、缓存与进程管理 |
| [实施方案](docs/IMPLEMENTATION.md) | 样片构造、命令行与异常验证 |

本包 alpha.4 收紧离线核验，未改变报告生成协议。已有完整报告无需仅因升级重做检测，检查器标识仍为 `0.1.0-alpha.2`。问题项可携带各自的 `state`，请保留损坏与证据不足的区别。

验证图像损坏前按流号检查解码记录。重复、错配或结构矛盾的检查需要重检。带有画面尺寸或几何帧数的音轨声明不能证明完整覆盖。

### alpha.5 损坏证据复核

某轨解码失败时，其他轨可以尚未检查或未完成。已声明完成的轨仍须符合本次检测模式，音频不能带有画面尺寸。遇到矛盾时，`validateEvidence` 返回 `UNRESOLVED`，请重新检测。真实的部分解码失败仍可作为阻断依据。检查器标识、完整性版本及报告格式均沿用原值。

### alpha.17 · 核对损坏原因

`check` 和 `validateEvidence` 共用损坏证据核验。若报告写着 `INVALID`，但解码器均未启动、失败行重复或原因仍是 `REQUEST_COVERED`，两者对这些冲突都返回 `UNRESOLVED` 和 `CONFLICTING_REPORT`。请先复检，避免因标签冲突要求用户换片。另一轨确有解码失败且逐流记录一致时仍可判定 `BLOCK`。移交历史报告仍需调用 `validateEvidence`。

### alpha.16 · 复核解码器未启动的旧报告

历史报告可能标为 `INVALID / DECODE`，但所有解码器均未启动。现在 `validateEvidence` 对此返回 `UNRESOLVED` 和 `CONFLICTING_REPORT`，请恢复工具后重新检测。若另一轨确实解码失败，且各轨记录相互一致，仍返回 `BLOCK`。本次只修正离线核验，沿用原报告格式和检测摘要。

### alpha.15 · MKV 和 WebM 的旋转方向

ffprobe 可能原样返回 `ROTATE` 或 `Rotate`。现在按大小写无关的键名读取，避免将竖屏素材按横屏放行。使用旧版报告的调用方应同步更新证据读取端并对这两种容器重新执行 `FULL`。旧版读取端可能拒绝新字段 `videoDisplayVersion`。其他格式沿用原报告。

### alpha.14 工具未能启动

`TOOL_UNAVAILABLE` 包括启动请求直接失败、系统无法分配文件描述符等情况。请检查工具路径、安装和系统资源后重试。启动失败时保留另一工具已取得的版本，未能启动的解码器对应的 `exitCode` 为空。报告不包含本机路径。

### alpha.13 清理期间取消

原件读取失败、空文件或必需工具不可用时，检测会先清理本次快照。若在此期间取消，返回 `CANCELLED / ABORTED`，命令行收到 SIGINT 后退出码为 130。此前的失败原因可从 `diagnostics.priorReason` 查看，清理失败另记在 `diagnostics.snapshotCleanup`。未取消时仍返回原失败结果。

### alpha.12 JPEG 资源释放与错误定位

JPEG 读到结束标记后仍须等待文件关闭。若关闭失败，检查为 `INCOMPLETE / INSPECTION_FAILED`，已观察的解码记录保留，不能凭此次结果放行。

检查问题时请同时读取 `code` 与 `path`。主画面选择错误指向 `primary`，请求中的无效摘要或长度指向 `expected.sha256` 或 `expected.byteLength`。当选择值有效、报告长度与它不符时，问题指向报告的 `byteLength`。既有错误码与证据格式保持不变。

### alpha.11 最终复读与关闭

检测会在交付结果前复读原文件，即使缓存命中也要等本次读取正常关闭。关闭失败时，已取得的解码记录仍可查看，结果为 `INCOMPLETE / READ_FAILED`。请检查文件和存储设备后重试。取消仍返回 `CANCELLED / ABORTED`。

### alpha.10 版本探测与解码证据

检查工具版本时，必需工具无法启动返回 `TOOL_UNAVAILABLE`。探测超时返回 `TIMEOUT`，进程异常退出或版本不可识别返回 `TOOL_ERROR`，输出过量和管道故障分别返回 `OUTPUT_LIMIT` 和 `PIPE_ERROR`。这些结果均未完成，不能作为成功缓存。只有当前 WebP 的内容需要 ImageMagick 时，才使用该工具的探测结果。

`NO_END_EVIDENCE` 表示工具正常退出，仍缺少完整结束依据。若该行的退出码为空或非零，整份报告存在矛盾，即使另一条流报告损坏也只能判为 `UNRESOLVED`。请重新检测原件。此次不改变报告格式或成功检测的摘要算法。

### alpha.9 快照清理失败

删除临时快照遇到文件忙等可重试错误时会有限重试。清理最终失败的原成功结果变为 `INCOMPLETE / SNAPSHOT_CLEANUP_FAILED`，保留已观察到的流和帧，不加入完成缓存。已失败、损坏或取消的检测保留原结论。两种情形都通过 `diagnostics.snapshotCleanup` 报告清理失败，不返回本机路径。

若看到此诊断，临时目录中可能仍有素材副本。请检查系统临时目录的空间、权限和占用，确认残留文件归属后再处理，重新检测原素材。

### alpha.8 解码结束证据

进度管道只认完整行的 `progress=end`。长行的后缀不能冒充结束标记，合法结束标记也不会因尾部空白过长而消失。既有报告没有保存进度原文。此前使用自定义解码器并遇到异常输出时，请从原文件重新检测。

### alpha.7 取消与共享检测

调用方可以为每次检测提供独立的 `AbortSignal`。取消一名订阅者只结束本次等待，保留已观察到的诊断信息。最后一名订阅者取消时会停止工具进程，等待退出并清理临时快照。即使同一信号上更早的监听器调用 `stopImmediatePropagation()`，版本探测和共享检测仍会响应取消。

本次不改变检查器协议、检测配置摘要或证据复用规则。正常完成与命中缓存均会移除本次安装的监听器。

### alpha.6 像素比与损坏判定

`imagePixelAspect(value: string | null): string | null` 可从根入口或 `/evidence` 导入。它返回图片已知像素比的最简正整数表示。未知或无效输入返回 `null`，不能当作方形像素。它仅用于比较，不能独立证明显示尺寸、检测覆盖或文件身份。

```ts
import { imagePixelAspect } from '@kongbu0621/media-quality-core/evidence'

const same = imagePixelAspect('4:2') === imagePixelAspect('2:1') // true
const unknown = imagePixelAspect(null) // null
```

正式封面报告允许缺少测量值（`null`），显式声明的零比例或非法比例要求重新检测。某一轨损坏时也会核实旁轨所声称的完成或中断原因。保留既有报告格式及检查器标识。
