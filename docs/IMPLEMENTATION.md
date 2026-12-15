# media-quality-core · 实施方案

**媒体事实与完整性检测**　｜　v0.1 设计草案，待实现和验证

1. 生成短小的彩条有声片、静音片、旋转样片、两种比例图片以及故意损坏的副本，记录输入摘要和期望属性。对不同版本工具用语义断言，不按错误字符串逐字匹配。
2. 首先打通库接口和薄 CLI 输出 JSON。验证正常、缺工具、不可读文件、尾部解码失败、取消、中文及含空格路径。命令行参数分项传递。
3. 同一视频供两个调用目标时复用一次完整检查。修改文件、检测配置或工具版本后必须重新检查。工具缺失不得返回空问题清单冒充通过。
4. 报告格式与检测器版本分开。新算法可增加可选字段。废弃字段或改变单位必须新建合同版本。旧报告仍可展示，缺少必要证据时重新检测。

## 头部可读、尾部残缺的回归样本

在新的临时目录运行以下命令。仅生成合成样本，要求 FFmpeg 具有 lavfi、mpeg4 和 AAC。最后一条用于观察严格解码失败。

```sh
ffmpeg -nostdin -v error -f lavfi -i testsrc2=s=320x240:r=25:d=2 -f lavfi -i sine=d=2 -map 0:v -map 1:a -c:v mpeg4 -q:v 6 -c:a aac -movflags +faststart ok.mp4
node -e "const fs=require('node:fs'), b=fs.readFileSync('ok.mp4'); fs.writeFileSync('broken.mp4', b.subarray(0, Math.floor(b.length*2/3)),{flag:'wx'})"
ffprobe -v error -show_entries stream=index,codec_type,duration,nb_frames -of json broken.mp4
ffmpeg -nostdin -v error -i broken.mp4 -map 0:v:0 -map '0:a:0?' -f null -
ffmpeg -nostdin -v error -xerror -i broken.mp4 -map 0:v:0 -map '0:a:0?' -f null -
```

在 FFmpeg 7.1.6 的一次 Linux 验证中，截断文件仍声明视频 2 秒、50 帧。普通解码报告错误但退出码为 0，严格模式非零。其他构建的诊断可能不同。验收要求是损坏样本不能被判完整，正常对照片须完成。另测旋转 90°、第二音轨损坏、无音轨、仅抽样、工具不可用和共享检测中途取消一个目标。

## 部分解码成功不等于全文件通过

复用前面的 `ok.mp4`，附加一条非默认红色视频流，并明确只解码第一条视频和音频。

```sh
ffmpeg -nostdin -v error -i ok.mp4 -f lavfi -i color=c=red:s=160x120:r=25:d=2 -map 0:v:0 -map 0:a:0 -map 1:v:0 -c copy -c:v:1 mpeg4 -disposition:v:1 0 extra.mp4
ffmpeg -nostdin -v error -xerror -i extra.mp4 -map 0:v:0 -map 0:a -f null -
ffprobe -v error -show_entries stream=index,codec_type,width,height:stream_disposition=default -of compact extra.mp4
```

预期严格解码成功，盘点为 0、1、2，实际检查为 0、1。全文件覆盖检查必须指出缺少索引 2。补测附图与主画面混排、额外音轨、内嵌字幕、未知流、盘点中断及流索引变化。不能以“多了一条流”为由把健康文件判为损坏。

## 画面与音轨长度不同

使用前面生成的 `ok.mp4`，保留两秒画面，换入三秒音轨。不要加 `-shortest`。

```sh
ffmpeg -nostdin -v error -i ok.mp4 -f lavfi -i sine=d=3 -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac mixed.mp4
ffprobe -v error -show_entries stream=index,codec_type,time_base,duration_ts,duration:format=duration -of compact mixed.mp4
ffmpeg -nostdin -v error -xerror -i mixed.mp4 -map 0:v:0 -map 0:a -f null -
```

本地 FFmpeg 7.1.6 对照结果为主画面 `25600 × 1/12800` 秒、音轨 `132300 × 1/44100` 秒、容器 `3.000000` 秒，严格解码成功。其他工具链按实际时间基校验。用通用闭上限 5/2 秒，`PRIMARY_VIDEO` 通过，`CONTAINER` 超限。删除容器时长后复测，后者未确定，前者不变。

校验 `inputSha256` 与读取同一份样片的独立 SHA-256 结果逐字一致。另测大写、前缀、截断、空值和非十六进制输入，不得命中成功缓存。重新计算仍应得到同一份规范摘要。
