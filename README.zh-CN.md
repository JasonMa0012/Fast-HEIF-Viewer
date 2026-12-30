# Fast HEIF Viewer

[English](README.md) · **简体中文** · [Windows x64 版本页](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases) · [便携 ZIP](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases/latest/download/FastHeifViewer.zip)

一款面向佳能 HDR PQ HIF 的 Windows 选片工具。直接浏览本地或 NAS 文件夹，检查曝光和焦点，给连拍打星、标色，再把选中的照片交给外部编辑器。无需导入图库或注册账户。

## 快速开始

1. 在版本页下载以 **`_x64-setup.exe`** 结尾的安装器。默认安装到当前用户目录，创建开始菜单入口，桌面快捷方式可选。如需便携使用，将 **FastHeifViewer.zip** 解压到单独的可写目录，保留 `plugins/Canon.dll` 的目录结构。
2. 从开始菜单启动，或运行 **FastHeifViewer.exe**。从应用菜单打开文件夹，也可以在命令行传入文件夹或单张照片路径。
3. 在网格中按住 **Ctrl**，滚轮向上放大缩略图，向下缩小。底部滑块会同步更新，程序会记住行高。
4. 双击照片进入全屏，单击在「适合」和 100% 间切换，按住拖动平移。全屏滚轮默认缩放，首次使用可选翻页，也可在「设置 → 通用」修改。方向键翻页，底栏可改星级和色标。按 **1–5** 打星、**0** 清除星级。在右栏筛选需要保留的照片。

### 运行环境

- Windows 11 x64 和 Microsoft Edge WebView2 运行时。安装版和便携版均无需安装 Node、Rust、Python 或 Visual Studio。
- 浏览采用 HEVC 编码的 HIF / HEIC 需要 HEIF 图像扩展和兼容的 HEVC 解码器。RAW 预览取决于系统 WIC 解码器。其他文件显示资源管理器的缩略图或图标。
- HDR 输出需要兼容的显卡驱动和显示器，并在 Windows 中开启 HDR。SDR 屏幕使用色调映射。安装包不含商业解码器、Adobe 程序或相机厂商 SDK。

## 选片与整理

| 功能 | 用法 |
| --- | --- |
| 浏览 | 文件树、收藏夹、按类型分组并支持搜索的元数据字段、佳能内嵌预览、原尺寸检查焦点。XMP 旁车不单独列出，也不占用筛选计数 |
| 佳能 HDR 查看帮助 | SDR 屏幕上先显示普通预览，停留后按拍摄机型和峰值自动替换为已优化的 SDR 效果。底栏 Canon V.A 图标亮起后可查看生效的曲线和峰值。在「设置 → 图像插件」中可单独开关插件，展开 Canon 行可指定机型、曲线、峰值、并行度或允许 HDR 屏幕使用。需要系统 Microsoft HEVC 视频扩展。其他相机保持原预览 |
| 性能 | 默认根据加载耗时与滚动速度调整并行度和预加载张数。可在「设置 → 性能与缓存」切换手动模式，调整各类磁盘上限、内存用量以及磁盘缓存的位置、容量和有效期。预览与索引默认保存在系统临时目录 |
| 全屏背景 | 在「设置 → 通用」选择纯黑、近黑、深灰、中灰或浅灰，默认近黑。每档都有配套的底栏、文字和控件颜色，独立于界面主题 |
| 界面 | 在「设置 → 通用」分别调整界面缩放（75%～150%）和文字大小（80%～150%）。Ctrl +/− 调整字号，Ctrl 0 恢复默认字号。照片仍可按 1:1 检查细节 |
| 选择与定位 | 按住 Shift 用方向键扩选或收缩选区。右键选中照片、文件夹或网格空白处，可直接选择「在资源管理器中查看」 |
| 筛选 | SDR 模式下 RGB 直方图显示 0～255。仅当窗口所在屏幕开启 HDR 且照片提供 HDR 预览时，才显示 nit 和 EV 刻度。支持星级、五色色标、格式、画面方向及常用拍摄参数 |
| 整理 | 直接拖到资源管理器或其他应用。拖到软件内文件夹时，确认复制或移动，并选择同名文件重命名、跳过或覆盖 |
| 精修 | 右键「运行」可在资源管理器中定位，或调用单独安装的 Photoshop 和 Camera Raw。佳能 HIF 进入 Camera Raw 需要额外安装 HIFtoACR，确认后生成 JXL 副本 |
| 语言 | 支持 11 种界面语言，默认跟随 Windows，也可在「设置 → 通用」手动指定 |

**浏览和切换写入目标都不会改动原片或旁车。** 右栏默认「写入源文件」，手动编辑时只更新支持写入的 HEIF / JPEG 原片。处理 RAW 或希望保留原片时，选「写入同名 XMP」，只更新旁车。要把已有旁车中的星级和色标导入原片，请在菜单中选择「导入 XMP 到源文件」。

批量编辑前建议备份原片。切换写入目标会清空元数据撤销记录。文件操作和显式导入无法通过本软件撤销。详见[元数据规则](docs/metadata.md)和[快捷键与使用说明](docs/使用说明.md)。

## 中国大陆与自动更新

安装版和便携版共用偏好和签名更新渠道。可从 Windows「设置 → 应用 → 已安装的应用」卸载安装版。保留共享偏好时，请勿勾选删除应用数据。若更新页显示 Microsoft Store 提示，请在商店检查更新。

在「设置 → 更新」可手动检查，亦可关闭启动时每天最多一次的自动检查。发现新版后，由你点击「下载并重启」。请先退出其他实例。程序验证清单签名及 ZIP 摘要，通过后才替换程序文件。更新检查不上传照片或 EXIF。

Windows 区域为中国大陆时优先尝试 GitHub 加速线路，失败后直连 GitHub。其他区域优先直连。更新使用系统代理和 Windows PowerShell。详见[线路、签名与故障恢复](docs/releases.md)。

## 构建与测试

[中文开发文档](MD/README.md) · [佳能 HDR 查看帮助的实现与限制](MD/佳能HDR查看帮助.md)

准备 Node.js 24、npm、Rust stable x64 MSVC 与 Clippy、Visual Studio 2022 C++ 桌面开发组件、Windows SDK 10.0.26100 或更新版本，以及 PowerShell 7。

```powershell
.\_Init.bat
.\_Build_And_Run.bat
.\_Release.bat
```

三个脚本分别用于按锁文件安装依赖并检查、启动开发版、在 `out/` 生成 NSIS 安装器和便携 ZIP。另可按[发布说明](docs/releases.md)生成未签名的 MSIX 预览包。[Windows CI](.github/workflows/windows.yml) 使用合成样本。安装 HEIF 与 HEVC 解码支持后，可在交互式 Windows 桌面的 `apps/desktop` 目录运行 `npm run verify`。详见[测试说明](docs/testing.md)、[WIC 后端](native/windows/README.md)与[佳能预览插件](native/canon/README.md)。

## 许可

项目代码采用 [MIT](LICENSE) 许可，第三方组件保留[各自的许可](THIRD_PARTY_NOTICES.txt)。佳能、Photoshop、Camera Raw 等名称仅说明兼容性。本项目独立于佳能、Adobe 和微软。
