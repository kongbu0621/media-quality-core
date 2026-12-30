# media-quality-core · 实施方案

**媒体事实与完整性检测**　｜　0.1.0-alpha.17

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

## 证据接口验收

1. 用 Node.js 24 执行 `npm ci`、`npm test`。保留原有 76 项检测回归。`test/evidence.test.mjs` 生成 PNG、JPEG、无损 WebP 和双主画面 MP4，独立读取文件求摘要，跨 JSON 往返核对根入口和子路径。
2. 分别删减、降级、增加或改变完整性版本和显示版本的类型。改变工具名、配置摘要、实际文件摘要、帧数及测量依据。只有当前、完整且相符的原件可通过。未知显示轴得以保留。改变平台条件无需重新运行解码器。
3. 使用历史稀疏投影证明结构检查与新决定互相独立。增加字符串诊断不影响结论。增加未知执行字段、改变流、检查区间和时长对象的字段，或传入非法 JSON，均不得放行。
4. 执行 `npm run test:pack`。临时项目离线安装本次 tgz，核对包内清单及 TypeScript 声明，调用独立 CLI 对合成 PNG 执行 FULL，再禁止加载文件及子进程模块并验证 `/evidence`。临时项目在检查结束时删除。
5. 破坏 PNG 头部校验和及截短 MP4，对照实际探测、抽样和完整解码的损坏原因。保留文件身份，单独改动检查器、工具、配置或失败依据，确认过期报告不能判定当前文件损坏。
6. 使用音画时长不同的 MP4，逆序排列解码行，分别缩短视频和音轨区间。检查流号、独立时间基、超出安全整数范围的负时间戳，以及两倍解码跨度与声明时长恰好相等和相差一刻度的条件。

本轮在 Linux、Node.js 24.24.0、TypeScript 5.9.3、FFmpeg 7.1.6 上运行。原有 76 项与证据接口 13 项合计 89 项通过，无跳过。隔离安装后，CLI、证据子路径和调用者类型检查均通过。

上一轮在临时副本中运行未变异的 11 项证据对照，每次只改编译产物中的一个条件，恢复原件后进行下一次。原有 10 项变异覆盖图片检查版本、生成协议、工具绑定、像素比例、显示检查版本、逐帧覆盖、显示尺寸一致性、字段集合、预期配置摘要及预期工具摘要。追加 4 项损坏依据和 5 项解码区间变异，包含提前返回损坏结论、错误流号、边界取等、浮点精度损失和遗漏音轨。全部 19 项均由断言检出，未将语法错误或超时计入检出数。

本轮对双画面 MP4 逐项核对。保留画面尺寸却把一条画面改标为音频时返回 UNRESOLVED，正常音画素材可用。损坏 PNG 使用原始失败行作对照，分别改变索引、行数、帧数、退出码和范围。临时副本复验原 19 项并追加 8 项变异，27 项均由断言检出。六种视频容器与四种图片样本的 558 次删项均未获得允许。

### alpha.5 验收

在 89 项基础上增加两组损坏报告与同文件多轨测试，共 91 项。用同一份音视频报告分别改变失败轨、正常轨、解码方式、退出码、帧数、原因及时间区间。检查部分失败与内部矛盾能够区分，完整解码与抽样的要求保持独立。另用真实双流 MP4 分别破坏音频包和视频包，FULL 与 SAMPLE 四组都能识别损坏，改坏完成轨的退出码后均要求重新核实。离线安装继续核对 CLI、类型和独立证据入口。

### alpha.17 验收

2026-12-30，Linux、Node.js 24.24.0，`npm ci --offline` 和 `npm test` 通过 117 项。[通用约束](../test/inspection.test.mjs)验证把成功报告只改为 `INVALID` 时须复检。[证据联测](../test/evidence.test.mjs)使用同一份双轨报告，分别调用无参数 `check`、带文件绑定的 `check` 和 `validateEvidence`。α16 的通用检查把未启动误判为损坏。α17 三者均要求复检，另验真实解码失败、缺一条检查、启动记录出现退出码、重复行的区别。报告格式和检查器标识不变。

### alpha.16 验收

2026-12-30 在 Linux、Node.js 24.24.0 离线运行 `npm test` 通过 116 项。[双轨 MP4 回归](../test/evidence.test.mjs)在 FULL 和 SAMPLE 下分别构造两轨未启动、另一轨确实解码失败和未启动记录出现虚假输出三种情形。旧版会把第一种误判为损坏。本版依次返回 `UNRESOLVED`、`BLOCK`、`UNRESOLVED`。

### alpha.15 验收

2026-12-30 在 Linux、Node.js 24.24.0 离线运行 `npm test` 通过 115 项。[真实 MKV 测试](../test/evidence.test.mjs)固定 64×48、90°，轮换三种标签拼写。限高 48 时显示高度 64 应拦截，编码高度 48 应通过。覆盖无标签、旧报告、版本异常及其他格式误带字段。[冲突测试](../test/inspection.test.mjs)覆盖非法角度、多标签冲突和标签与矩阵冲突。

### alpha.14 验收

2026-12-30 在 Linux、Node.js 24.24.0 离线安装，`npm test` 通过 113 项。[启动失败测试](../test/inspection.test.mjs)分别模拟路径过长导致同步抛错，以及文件描述符耗尽时没有标准流的失败。版本探测保留另一工具的版本，逐流解码记录空退出码。检查关闭顺序、调用方原有监听、失败后缓存和正常重试。另在独立进程降低可用文件描述符上限复现 `EMFILE`，未遗留取消监听。

### alpha.13 验收

2026-12-30 在 Linux、Node.js 24.24.0 离线构建，`npm test` 通过 111 项。[取消测试](../test/inspection.test.mjs)在删除独占快照时触发中断。缺失文件和空文件均输出取消报告，命令行退出码为 130，输出不含输入路径。另让工具不存在且删除报错，核对原故障与清理告警同时保留，活动任务、订阅和缓存计数均为零。

### alpha.12 验收

2026-12-30 在 Linux、Node.js 24.24.0 从缓存离线安装，`npm test` 通过 109 项。用 `npm run test:pack` 复核独立安装、命令行、证据接口与类型。

- [JPEG 回归](../test/inspection.test.mjs)让结束标记跨越两次读取，分别验证关闭正常、关闭报错与关闭时取消。文件先关闭，再清理快照。报错和取消均不缓存成功结果，不泄露临时路径。
- [证据回归](../test/evidence.test.mjs)核对报告和预期参数中的长度、摘要、主流、版本、检测配置及工具链绑定。普通检查保留空文件的损坏判定，正式交付仍要求正长度。

### alpha.11 验收

2026-12-30 在 Linux、Node.js 24.24.0 的空目录使用缓存安装。`npm test` 通过 106 项。用 `npm run test:pack` 复核离线安装、命令行、证据接口和类型。

[文件关闭回归](../test/inspection.test.mjs)对最终复读注入关闭错误，分别覆盖冷缓存、命中缓存及关闭时取消。旧版可能在关闭前返回成功。复测须保留解码记录，取消返回 `ABORTED`，其余失败返回 `READ_FAILED`，不得新增缓存、泄露路径或残留取消监听。恢复正常文件读取后，原实例可再次通过检测。

### alpha.10 验收

2026-12-30 在 Linux、Node.js 24.24.0 空目录使用本地缓存安装。`npm test` 通过 105 项，`npm run test:pack` 通过独立安装、命令行、离线证据与类型检查。

[工具回归](../test/inspection.test.mjs)覆盖版本探测超时、异常退出、无法识别、输出超限、选用可选解码器以及缓存隔离。[证据回归](../test/evidence.test.mjs)使用双轨样本，将一条失败流与一条缺少结束依据的流配对。在完整与抽样模式下，零退出码保留可证明的损坏，非零或空退出码只返回未确定。

### alpha.9 验收

2026-12-30 在 Linux、Node.js 24.24.0 的空目录从本地缓存安装后，`npm test` 通过 101 项。`npm run test:pack` 通过隔离安装、命令行、离线证据和类型检查。

[四组快照清理回归](../test/inspection.test.mjs)在删除接口模拟文件忙且重试耗尽，检查重试参数。分别验证共享任务、跟随者与缓存命中、空输入与检测失败、取消。核对逐流观察、原始原因、活动计数和缓存，再由测试删除残留副本。未改变 `Inspection/v1` 或 `MediaEvidence/v1`，也不承诺进程被强杀后的自动清理。

### alpha.8 验收

2026-12-30 在 Linux、Node.js 24.24.0 的独立副本运行 `npm test`，97 项通过。`npm run test:pack` 完成隔离安装、命令行、离线核验和消费端类型检查。

[进度回归](../test/inspection.test.mjs)覆盖每个分片点和逐字符输入。工具退出码为零且输出一帧时，`copyprogress=end` 后跟 4,084 个空格仍返回 `NO_END_EVIDENCE`，缓存为空。完整标记加 CRLF 和 16,384 个空格仍通过。继续使用 `Inspection/v1` 和检查器 `0.1.0-alpha.2`，曾出现异常进度的旧结果需从原件重新获取。

### alpha.7 验收

2026-12-30 在 Linux、Node.js 24.24.0 的独立源码目录通过 96 项测试，归档经隔离安装、命令行、证据核验及消费者类型检查。检查器仍为 `0.1.0-alpha.2`，沿用原证据协议。

运行 `npm test` 和 `npm run test:pack`。在[检测回归](../test/inspection.test.mjs)中，先在调用方信号注册阻止传播的监听器，再启动受控版本探测。待工具就绪后取消，必须在 2 秒内收到 `CANCELLED`，不能等到 8 秒的工具超时。两名订阅者共用同一解码时先取消一人，另一人仍在，取消最后一人后检查进程和活动计数。正常路径与缓存命中另检查只留下调用方自己的监听器。

### alpha.6 验收

严格编译及 94 项测试。新增真实损坏报告的附图与多轨边界、图片比例相等性和缺值对照。对实际 PNG、JPEG、MP4 各合成五种输入，4/2 与 2/1 探测结果一致。零分母、零分子不能替代未知。使用 `npm run test:pack` 在空项目检查 CLI、离线证据、比例比较和公开声明，不要求调用方另装 Node 类型包。
