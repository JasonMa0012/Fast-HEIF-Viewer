# 桌面程序验证

## Windows CI 和无相册环境

使用 Windows x64、PowerShell 7、Node.js 24、Rust stable MSVC 与 Clippy、Visual Studio C++ x64 工具、含 MakeAppx 的 Windows SDK 和 WebView2 Runtime。图形测试需要 Windows 桌面会话、Windows Shell 和可写的本地临时目录。首次安装依赖和构建需要能访问 npm、Cargo 和 Tauri 的 NSIS 工具下载源。下列流程无需原片、网络盘、HEVC 解码器、FFmpeg 或 Photoshop。

从项目根目录执行，与 [Windows CI](../.github/workflows/windows.yml) 的主要验证步骤一致。

```powershell
Set-Location apps/desktop
npm ci
npm run verify:unit
npm run tauri:build
npm run test:installer
npm run package:msix -- -Preview
pwsh -NoProfile -File ../../tests/images.ps1 -Portable
npm run test:updates
npm run test:languages
npm run test:files
```

- `verify:unit` 检查前端模型、翻译与占位符、发布构建、Rust 测试、许可清单及静态检查。也可在根目录单独运行 `tests/verify-unit.bat`。
- `test:installer` 本地重新打包独立名称的安装器，托管 CI 使用原名安装器。验证拒绝覆盖其他卸载器、带空格的中文路径、开始菜单和桌面快捷方式默认值、卸载项、五个文件摘要、安装版启动和 Canon 加载。通过资源管理器读取开始菜单快捷方式的 Unicode 目标，与预期 EXE 分别解析为实际路径后比较。用临时注册项模拟旧版本，核对便携路径不会改写版本，重装后卸载并保留额外文件。交互复核时应再检查完成页默认启动、主动勾选桌面图标和卸载后移除。
- `package:msix -- -Preview` 执行 SDK 清单校验、生成未签名包并核对九个输入文件。`test:updates` 在独立 WebView2 下模拟商店身份，检查自动与手动更新入口。同时验证主菜单末项直达设置的「关于」页、项目地址、离线许可全文及性能页切换。可选的 [MSIX 包身份实测](releases.md) 会调用 Windows 的 `Invoke-CommandInDesktopPackage` 验证程序启动、插件和原生更新拦截，不修改开发人员模式或信任证书。
- `images.ps1 -Portable` 编译原生测试，生成 8 种 EXIF 方向的 JPEG，检查裁切、缩放和 Shell 预览。Canon 插件检查合成横竖 HIF 的 24 块布局、PQ、缩略图、EXIF、XMP 和损坏头。Rust 在内存中定位并改写主图关联的 XMP，拒绝丢失关联的包。对横竖两份样本测试修改机型、ISO、标题、EXIF 和 XMP GPS 后的图块完整性。这一档不解码 HEVC 像素。
- `test:languages` 使用两张合成 BMP，读取 Windows 语言偏好并切换全部 11 种界面语言。检查设置、关于页、侧栏、运行菜单、选区、筛选条件、重载后的偏好和 800 × 600 布局。区域匹配、备选语言与英语回退通过隔离的 WebView 模拟，不修改 Windows 设置。
- `test:files` 使用 BMP、HIF、文本、未知扩展名和无后缀文件。检查目录恢复与收藏、Shell 图标、直方图、星级、色标和筛选、旋转与撤销、标题与自定义 EXIF、旁车写入和原文件字节、拖放确认、重名策略、重命名、新建子目录、移动和复制到预设目录、删除确认、整批修改标题、底栏写入进度与计数、手填 GPS、CSV / GPX 插值、逐张读取写入的 EXIF 与 XMP 坐标以及撤销后的字节一致性。调用 Photoshop、Camera Raw、资源管理器的请求在测试中拦截，核对运行菜单、参数和取消行为。
- `test:files` 同时检查旧默认字段迁移、标题和说明的按需勾选与恢复默认、合并曝光、GPS 行、旁车及复制失败时菜单仍可用。切图后勾选字段的顺序应保持不变，缺值显示「无数据」，空 GPS 行没有地图按钮。「仅显示当前文件的字段」仍按实际值筛选。默认拦截坐标复制和地图启动，不会把位置发到外部。仅在可以覆盖系统剪贴板的测试环境设置 `FHV_TEST_CLIPBOARD=1`，使用合成位置核验 Windows 剪贴板。地图链接由 Rust 测试分别检查坐标顺序、范围和 WGS-84 参数。
- 跨窗口拖放分两段验证。界面测试检查两张选中照片拖到窗口边缘后传给 `drag_files` 的完整选择。Rust 的 `explorer_folder_accepts_dragged_selection` 把真实 OLE 数据交给 Windows 文件夹的 IDropTarget 并核对内容。两段测试未覆盖跨窗口连续鼠标手势。CF_HDROP 测试不替换桌面剪贴板。

[桌面驱动](../apps/desktop/scripts/cdp.mjs) 使用独立的临时相册、应用缓存、WebView2 配置和本地调试端口。截图位于 `out/ui-tests`。脚本在本地尝试把专用临时目录送入回收站，失败时保留并报告路径。GitHub 托管运行器由平台回收临时卷。

本机窗口测试与只读基准默认在独立的 Windows 桌面启动查看器，不切换当前桌面或恢复旧焦点。WebView2 在后台继续渲染，脚本直接向测试页面发送输入。隔离失败会停止测试。需要看窗口时，在 `apps/desktop` 下用 PowerShell 单次运行 `pwsh -NoProfile -Command '$env:FHV_TEST_VISIBLE="1"; npm.cmd run test:ui'`。仅 GitHub 托管虚拟机的专用 WebView2 配置默认沿用直接启动方式。窗口测试不验证物理键鼠输入和屏幕观感。

## 合成相册与完整图像测试

[生成器](../tests/fixtures.mjs) 以固定的明暗色块生成 20 张 8192 × 5464 的 HDR PQ HIF 和 10 份 XMP 旁车。12 张横拍、8 张竖拍，含 320 与 1620 像素预览、模拟 EXIF、主图 XMP 和 24 块 Main10 HEVC 网格。每张的时间戳不同。色块能验证旋转、解码和高光，无法代表真实照片的色彩、压缩复杂度或性能。

自动测试每次生成新相册。手工查看时可从根目录运行 `pwsh -NoProfile -File tests/prepare-samples.ps1`，脚本输出新建的 `out/generated-*` 路径。也可指定 `-Destination`，已有目录会被拒绝。测试默认使用 [四个压缩码流](../tests/patterns.json)，不需要安装编码工具。维护码流时可用下列命令从纯色像素重新编码，命令会更新 `tests/patterns.json`。可用 `hevc_nvenc` 代替 `libx265`，编码器和版本会影响字节结果。

```powershell
node tests/encode-patterns.mjs ffmpeg.exe libx265
```

完整测试需要系统 WIC 的 HEIF 与 HEVC 支持、Windows 属性处理器、本地回收站，以及支持 WebGPU 扩展亮度的图形环境。后台启动器和外部程序的参数记录器用 .NET Framework 4.x 自带的 csc.exe 构建。`test:ui` 检查测试窗口所在的桌面。若高缩放导致窗口宽度已占满工作区，脚本会先缩小测试窗口再验证最大化与还原，系统缩放保持不变。从项目根目录执行 `npm --prefix apps/desktop run verify` 或 `tests/verify.bat`。

- `npm run test:images` 解码横竖 HIF，比较 WIC 与插件的 SDR、HDR 半浮点、整图网格和跨块裁切，核验 Windows 可读的评级、内嵌包、旁车冲突与撤销。
- `npm run test:convert` 在隔离配置和合成相册上检查格式转换及佳能导出插件，覆盖 HEIF 的 EXIF 方向、内嵌 XMP、隐私开关、重开后的信息显示、JPEG 保留与移除拍摄信息、PNG 内的拍摄信息和无元数据 HEIF 的首次 GPS 写入。按[开发与验证](../MD/开发与验证.md)单独执行 HEVC 编码器回读测试。
- `npm run test:canon` 使用成品和独立配置目录，验证插件行展开和单独开关、普通帧到查看帮助的替换、底栏曲线与峰值、手动设置和重载、关闭与重置、滚动跳过、全屏切图、1:1 以及其他文件像素和原片不变。合成样例覆盖 `Canon EOS R5m2` 简写与编码面大于可见尺寸的两级缩略图。需要系统 Microsoft HEVC 视频扩展。原生测试还核对 20 组曲线在两种模式、两种输入范围下的 RGB10 结果。详见[佳能查看帮助复验](../MD/开发与验证.md)。
- `npm run test:loupe` 验证全屏首次滚轮选择、缩放比例、平移、高清视口、佳能 V.A 标志、色标保存与清除、写入进度条及翻页。核对全屏下 Ctrl + 滚轮缩放单图时网格行高不变。用临时合成图测试，不写用户照片。缩放起点的横坐标取视口宽度的一半，避免拖动提前碰到图像边界。连续拖动过程中核对画布的实际位置变化，松手后核对裁切请求数量。
- `npm run test:ui` 验证双击最大化与恢复、网格和全屏、1:1 裁切、切换主题、筛选计数、批量评级、只读拒写、撤销和重试保护。网格测试包含筛选后按住 Shift 与方向键、反向缩选、Ctrl + Shift 追加以及 Shift + Home / End 跨屏选择。对同一张 PQ 照片模拟 SDR → HDR → SDR，核对三条直方图曲线、横轴、分区和高光阈值提示。解码和显存回读走发布版代码，无法测量物理屏幕亮度。
- `npm run test:without-plugins` 使用独立 EXE，检查 WIC 方向、三星和清星，并逐字节验证只有评级数字变更。
- `npm run test:loading` 用 144 张合成 HIF 在独立的配置目录中检查自动并行数与预加载张数、并行峰值、手动模式恢复、屏外预加载、缓存位置、容量、过期和清理。重新加载后等待首批预取完成，在 1440 × 900 的视口内按每秒 1200 个 CSS 像素向下滚动 4.5 秒。统计每张新进入视口的照片是否已有画布、是否已达到目标预览质量，排除首屏。再发送普通滚轮和 Ctrl + 滚轮输入，核对列表滚动、行高保存、重排后指针所指照片的垂直位置，并确认界面缩放与全屏滚轮偏好不变。仅模拟系统目录选择器的返回值。此项不测量网络延迟和屏幕实际刷新。
- `npm run test:appearance` 在临时目录中启动独立配置，核对默认缓存位置。在测试用 WebView2 内以 100% 初始显示缩放采样黑、白两张照片的亮色多选边缘和单像素内框，不改变 Windows 显示设置。验证主键盘、小键盘、字号和界面缩放分别保存与重载，在 800 × 600 下检查两项均为 150% 的布局。使用 150% 显示缩放和 125% 界面缩放，确认不同字号下的照片仍保持 1:1 像素尺寸。
  在全屏按 Ctrl + 逗号打开通用设置。在亮色和暗色主题下逐档切换背景，核对底栏随之变化、两种主题的同档颜色一致、重载后保留选择。按 WebView2 的计算样式检查文件名、状态、图标、已选和未选星标与缩放按钮对比度至少为 4.5∶1，切换时保留原画布与 1:1 尺寸。`test:languages` 核对 11 种界面的全屏背景选项名称。

## 可选的实拍与集成验证

以下路径由测试者显式提供，不扫描本机相册。相机测试使用独立副本。横竖 HIF 应符合上述 Canon PQ 网格和预览尺寸，保留可写、未评级的原始 XMP 和拍摄 EXIF。RAW 需要对应的 WIC 解码器。命令从项目根目录运行。

```powershell
pwsh -NoProfile -File tests/images.ps1 -Landscape $landscape -Portrait $portrait -Raw $raw
$env:FHV_TEST_CR3 = $cr3
npm --prefix apps/desktop run test:files
node apps/desktop/scripts/verify-loading.mjs $hifFolder
```

`-Raw` 和 `FHV_TEST_CR3` 均可省略。只测真实 RAW 时，运行 `pwsh -NoProfile -File tests/images.ps1 -Raw $raw` 即可继续使用合成 HIF。设置 `FHV_TEST_CR3` 后，文件测试还会检查 CR3 解码、EXIF、色标旁车和原始字节。

滚动测试也可传入包含 HIF 的文件夹。测试只复制前 144 张到临时相册，数量不够时在临时相册内对副本创建硬链接，重复到 144 张。实际取图来自本机临时磁盘，同一份照片的重复访问可命中系统文件缓存。

`npm --prefix apps/desktop run test:acr` 需要完整的 HIFtoACR 安装，可用 `HIFTOACR_PATH` 指向可执行文件。默认转换合成 HIF，也可用 `FHV_TEST_HIF` 指定实拍输入。脚本检查生成和复用 JXL，不启动 Photoshop。

[只读性能测试](../apps/desktop/scripts/benchmark.mjs) 仅在显式传入绝对目录后运行，直接浏览该目录。需要一星照片、足够翻片的不同照片和可见的六张网格预览。脚本核对运行前后的文件名、大小及修改时间。

```powershell
node apps/desktop/scripts/benchmark.mjs $album
```

## 历史版本基准

下列性能数据来自全文件浏览改版之前，记录于 2026 年 12 月 27 日。运行环境为 Windows 11 x64，当前输出为 SDR，WebView2 窗口 1441 × 901，缩放 175%。选片样本为 EOS R5 Mark II 的 HDR PQ HIF，原始分辨率 8192 × 5464。以下是本机观测值，未与 FastRawViewer 同机同条件计时。

### NAS 上的实际选片

运行 [只读基准](../apps/desktop/scripts/benchmark.mjs)，从启动发布程序开始计时。使用空的应用索引、预览缓存及 WebView2 配置目录，保留 Windows 和 NAS 的文件缓存。脚本先读取目录清单，滚动三屏再打开单图，翻片 20 次，回网格点一星。运行前后对比文件名、字节数、修改时间，三者未变。

| 项目 | 本轮实测 |
| --- | ---: |
| 首张缩略图出现 | 751 ms |
| 六张缩略图出现 | 805 ms |
| 六张 800 px 网格预览完成 | 1,176 ms |
| 全部 3,062 张星级读取完毕 | 4,868 ms |
| 首次进入 1620 px 单图，目标画布完成 | 293 ms |
| 预取后翻片 20 次，P50 / P95 | 14.6 / 17.8 ms |
| 一星筛选结果出现 / 首张小图 / 首张 800 px | 5.9 / 143 / 318 ms |

2,514 张未评级，548 张一星，其他为零。每次按右键前在当前照片停留 350 ms，使相邻预取有机会完成。测量输入事件到 WebView2 下一次观察到对应目标画布就绪的时间，20 次画面像素采样均有变化。这个数据不覆盖随机跳转、无预取高速连按、原尺寸解码或物理屏幕扫描延迟。原始报告位于 `out/ui-tests/benchmark-final.json`。

### 写入、显示与外部程序

- 实拍样本包含 12 张横拍、8 张竖拍和 10 份旁车。桌面自动化复制到额外的临时目录，打开、翻片、切换显示、筛选和调用测试程序后对比全部文件的 SHA-256。单图、多选、清星、撤销、原片和旁车评级不一致、显式导入色标、只读拒写、重载后手动重试和拒绝重试同名替换文件均有测试。
- 无插件测试仅复制 EXE，打开一横一竖两张 HIF，检查解码来源、方向、写入三星、反引号清星以及原图除评级数字外字节一致。网络写入另在 SMB 独立目录的三张副本上测试，详见 [写入机制及限制](metadata.md)。不模拟 NAS 突然断电或断网。
- Windows 原生测试覆盖 8 种 EXIF 方向、裁切、真机 HIF 的 SDR 映射和 HDR 半浮点。Canon 测试比较横竖照片、不同预览尺寸、主图 24 块拼接和 100% 跨块裁切。见 [Windows 后端](../native/windows/README.md) 与 [Canon 插件](../native/canon/README.md)。
- 主题测试既手动指定亮色和暗色，也通过 WebView2 模拟系统首选外观变化，重载后检查偏好保存。截图保存在 `out/ui-tests`，包括 light、dark、rated、settings、native-wic。
- 屏幕切换测试模拟 SDR 和 HDR（SDR 白点 203 nit）的模式响应。文件解码、进程间传输、半浮点纹理和着色器走实际发布代码。对 [WebGPU 扩展亮度画布](https://developer.mozilla.org/en-US/docs/Web/API/GPUCanvasContext/configure) 做 GPU 回读，观察到超过 1.0 的值，约 1.80。这是画布分量，不能代表实测屏幕亮度。确认切回 SDR 后恢复实际屏幕模式检测。本机未打开系统 HDR，尚需实屏检查高光、跨屏切换及色彩观感。
- 桌面测试用独立的 Windows 参数记录程序确认 R 传入多张照片的路径、顺序和中文空格。另用已有 HIFtoACR 的运行环境和 convert.py 实际新建 JXL 并按像素校验复用。未启动 Photoshop 或操作 Camera Raw 窗口。

### 以往的外部程序实测

本机另以发布版的右键菜单实际调用 Photoshop 2027、Camera Raw 19.0 和 Windows 资源管理器。测试使用独立副本。

- PS 以 HEIF 格式打开两张 HIF，分别得到 8192 × 5464 的 RGB 8 位文档。文件名包括中文、空格和字面量 `%20`。
- Photoshop 未运行时选中 CR3 和 HIF，确认后 Camera Raw 直接弹出 CR3 编辑窗口。取消后没有为第二张 HIF 生成 JXL。原生 Camera Raw 无法解析该佳能 HDR PQ HIF。单独选中 HIF 并确认转换后，生成的 `_ACR.jxl` 可以进入 Camera Raw 窗口。测试取消退出，未保存修图结果。
- 从 Shell 读取到资源管理器中实际选中的 HIF、CR3 两个完整路径。测试后复核源样片与测试输入的 SHA-256 一致。
