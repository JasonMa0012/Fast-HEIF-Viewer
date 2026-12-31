# Windows 图像后端

`wic.cpp`、`shell.cpp` 和 `convert.cpp` 由桌面应用的 `build.rs` 静态链接。即使 `plugins` 目录为空，仍然可以打开系统 WIC 支持的照片。安装 HEIF 和 HEVC 扩展后可打开本次的佳能 HIF。插件可通过 [C ABI](../api.h) 将内存中的压缩图像交还给该后端。

## 编码

[格式转换](../../MD/格式转换.md) 使用 WIC 编码 JPEG 和 PNG，HEIF 通过系统 Media Foundation 编码器生成。与浏览共用 `frame.hpp`，导出失败不会请求 Shell 缩略图。HEIF 转 HEIF 可在 `heif_export.hpp` 中附上宿主验证过的 EXIF 和内嵌 XMP，校正 EXIF 方向、尺寸和颜色空间，不引用原文件的预览。

## 解码

- `fhv_info` 在解码帧上读取尺寸、相机、镜头、拍摄时间、曝光、光圈、感光度和焦距。遇到缺失字段返回空字符串。WIC 未直接报告的 PQ 与 XMP 字节位置可由格式插件识别。WIC 接手的 HEIF 由 Rust 另行定位主图的内嵌 XMP。
- `fhv_decode` 支持只读文件和内存输入。返回紧凑 BGRA8 或线性 scRGB RGBA16F，调用者用 `CoTaskMemFree` 释放。普通 JPEG 即使请求 HDR，仍返回 SDR。
- RAW 照片先尝试系统 WIC，具体机型取决于已安装的解码器，如 Windows 原始图像扩展。相机名、尺寸等信息来自解码器，可能与相机的成片不同。扫描线程把可用的 EXIF 数据写入本地索引，同一文件版本可重复使用。
- 遇到其他文件类型或无法解码的整图，`fhv_shell_preview` 通过 `IShellItemImageFactory` 依次获取资源管理器缩略图、图标。若都不可用，再通过 `SHGetFileInfoW` 取关联图标。系统预览使用透明 BGRA8，大小由系统提供，缩略图长边至多 1024 像素，图标至多 256 像素。原尺寸裁剪仍需实际解码器支持。
- 对完整 HEIF 照片及内嵌预览，优先按目标尺寸解出 FP16，再通过 `IWICImagingFactory3::CreateBitmapToneMapper` 和 `InitializeForSdrTarget` 对整个画面进行一次 SDR 色调映射。编译用 SDK 未包含该接口、运行时不支持或转换失败时，回退到解码器直接输出 SDR。普通 FP16 到 8 位转换会丢失高光，不能作为替代。
- 对 `tile=1` 的主图块和单独裁剪，保留解码器直接输出 SDR 的路径。分块调用独立的色调映射器会让每个块依据局部亮度各自调整。整幅图统一映射与逐块直接解码对比，2819 和 4659 每通道平均绝对差均小于 1 个色阶。
- 缩图优先取帧自带的缩略图。HEIF 还要求其像素格式与主图相同，避免对 SDR 主图使用遗留的半浮点 HDR 缩略图。长边为上限，WIC 协商的竖图尺寸可能比请求少一两个像素。裁剪坐标使用最终显示方向，裁剪时长边参数置零。Windows HEIF 解码器已处理容器旋转，JPEG 等其他格式应用 EXIF 的八种方向。
- 单个输出缓冲上限 512 MiB。非插件路径请求中图或裁剪时仍可能由 WIC 读取整张照片。插件可以选择独立的压缩图像项以减少读取。

## 显示与测试

`fhv_hdr` 查询当前窗口主要覆盖的输出，按 DXGI 当前色彩空间判断 HDR 是否启用。`fhv_white` 按输出读取 [Windows SDR 白电平](https://learn.microsoft.com/en-us/windows/win32/api/wingdi/ns-wingdi-displayconfig_sdr_white_level)，单位为 nit，查询不到时返回 203。这里只检测系统状态，不修改系统设置。真实 HDR 呈现仍需在开启 HDR 的显示器上单独验收。

从项目根目录运行以下命令，需 MSVC x64 和 Windows SDK。

```powershell
pwsh -NoProfile -File native/windows/tests/run.ps1
```

默认测试在内存中创建 JPEG，检查所有 EXIF 方向、每个方向的裁剪像素、尺寸调整、错误输入和 SDR/HDR 标志。使用合成横竖图运行 HEIF、EXIF、文件与内存一致性、SDR 亮度、FP16 高光及裁剪测试。此项需要系统 HEIF 与 HEVC 解码支持。

```powershell
pwsh -NoProfile -File tests/images.ps1
```

默认测试还会请求项目头文件的资源管理器预览，验证返回的图标或缩略图包含可见像素。可额外传入 `-Raw <RAW 文件路径>`，验证已安装的 WIC 解码器能解析该机型的 RAW 并生成 320 像素预览，同时检查 Windows Shell 的预览回退。
