# Fast HEIF Viewer

[English](README.md) · **简体中文** · [下载 Windows x64 便携版](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases/latest/download/FastHeifViewer.zip) · [版本记录](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases)

一款面向佳能 HDR PQ HIF 的 Windows 选片工具。直接浏览本地或 NAS 文件夹，检查曝光和焦点，给连拍打星、标色，再把选中的照片交给外部编辑器。无需导入图库或注册账户。

## 快速开始

1. 将 **FastHeifViewer.zip** 解压到有写入权限的本地目录，保留 `plugins/Canon.dll` 的目录结构。
2. 启动 **FastHeifViewer.exe**。从应用菜单打开文件夹，也可以在命令行传入文件夹或单张照片路径。
3. 双击照片进入全屏，用方向键翻页，按 **1–5** 打星、**0** 清除星级。在右栏筛选需要保留的照片。

### 运行环境

- Windows 11 x64 和 Microsoft Edge WebView2 运行时。便携版无需安装 Node、Rust、Python 或 Visual Studio。
- 浏览采用 HEVC 编码的 HIF / HEIC 需要 HEIF 图像扩展和兼容的 HEVC 解码器。RAW 预览取决于系统 WIC 解码器。其他文件显示资源管理器的缩略图或图标。
- HDR 输出需要兼容的显卡驱动和显示器，并在 Windows 中开启 HDR。SDR 屏幕使用色调映射。安装包不含商业解码器、Adobe 程序或相机厂商 SDK。

## 选片与整理

| 功能 | 用法 |
| --- | --- |
| 浏览 | 文件树、收藏夹、自定义 EXIF 字段、佳能内嵌预览、原尺寸检查焦点 |
| 筛选 | RGB 直方图、星级、五色色标、格式、画面方向及常用拍摄参数 |
| 整理 | 直接拖到资源管理器或其他应用。拖到软件内文件夹时，确认复制或移动，并选择同名文件重命名、跳过或覆盖 |
| 精修 | 右键「运行」可在资源管理器中定位，或调用单独安装的 Photoshop 和 Camera Raw。佳能 HIF 进入 Camera Raw 需要额外安装 HIFtoACR，确认后生成 JXL 副本 |
| 语言 | 支持 11 种界面语言，默认跟随 Windows，也可在「设置 → 通用」手动指定 |

**浏览不修改原片。** 变更星级、色标、说明或方向时自动写入元数据。符合条件的 JPEG / HEIF 可能修改原片，RAW 使用 XMP 旁车。批量编辑前建议备份原片。元数据撤销不覆盖文件移动、复制等操作。详见[元数据规则](docs/metadata.md)和[快捷键与使用说明](docs/使用说明.md)。

## 中国大陆与自动更新

在「设置 → 更新」可手动检查，亦可关闭启动时每天最多一次的自动检查。发现新版后，由你点击「下载并重启」。请先退出其他实例。程序验证清单签名及 ZIP 摘要，通过后才替换程序文件。更新检查不上传照片或 EXIF。

Windows 区域为中国大陆时优先尝试 GitHub 加速线路，失败后直连 GitHub。其他区域优先直连。更新使用系统代理和 Windows PowerShell。详见[线路、签名与故障恢复](docs/releases.md)。

## 构建与测试

准备 Node.js 24、npm、Rust stable x64 MSVC 与 Clippy、Visual Studio 2022 C++ 桌面开发组件、Windows SDK 10.0.26100 或更新版本，以及 PowerShell 7。

```powershell
.\_Init.bat
.\_Build_And_Run.bat
.\_Release.bat
```

三个脚本分别用于按锁文件安装依赖并检查、启动开发版、在 `out/` 生成便携包。[Windows CI](.github/workflows/windows.yml) 使用合成样本。安装 HEIF 与 HEVC 解码支持后，可在交互式 Windows 桌面的 `apps/desktop` 目录运行 `npm run verify`。详见[测试说明](docs/testing.md)、[WIC 后端](native/windows/README.md)与[佳能预览插件](native/canon/README.md)。

## 许可

项目代码采用 [MIT](LICENSE) 许可，第三方组件保留[各自的许可](THIRD_PARTY_NOTICES.txt)。佳能、Photoshop、Camera Raw 等名称仅说明兼容性。本项目独立于佳能、Adobe 和微软。
