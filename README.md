# media-quality-core

**媒体质量检测**

从本地媒体文件提取可复核的属性和完整性证据，让剪辑和发布工具复用检测结果。首轮覆盖视频、内含音轨与封面图片。

P0a 预发布版已实现本地媒体探测、抽样和逐流完整解码。无运行时 npm 依赖。

## 本地验证

需要 Node.js 24 和 PATH 中的 ffprobe、ffmpeg。回归用例使用 FFmpeg 7.1 的 lavfi、mpeg4、AAC、PNG 及旋转参数。工具由调用方提供。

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

检测对象为调用方可控的本地普通文件。每次请求用独立临时副本隔离解码，预留至少等于文件大小的临时空间，结束后清理。报告只含摘要和可用事实。默认逐进程超时 120 秒，长视频请显式设置 `timeoutMs`。SAMPLE 默认检查前 1000 毫秒，可指定 `sampleMs`。第二个参数可指定可信工具路径和流索引 `streams`，第三个参数为 AbortSignal。

同一实例仅在字节、配置和工具链一致时共享检测。缓存位于内存，命中仍须读取输入并核对工具版本。`check` 另行要求全文件覆盖，列出多余、缺失、未知及未覆盖的流。检测时支持常见 MOV/MP4、Matroska/WebM、AVI、MPEG-TS 和单图 PNG/JPEG/WebP。不接收播放列表。非方形像素或无法确定的旋转不推测显示尺寸。没有响度或静音判定。

## 职责范围

按通用条件检查媒体事实。各平台的限制、发布策略和自动修复由调用方或其他组件负责。

## 首个验收场景

对一份头部可读、尾部损坏的样片分别执行元数据探测和解码检查。报告须区分已检查的范围，不能用探测成功代替全片验证。

## 设计文档

| 文档 | 关注点 |
| --- | --- |
| [需求](docs/REQUIREMENTS.md) | 检测覆盖度与失败信号 |
| [架构](docs/ARCHITECTURE.md) | 探测、解码、缓存与进程管理 |
| [实施方案](docs/IMPLEMENTATION.md) | 样片构造、命令行与异常验证 |
