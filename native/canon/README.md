# Canon.dll

这是 FastHeifViewer 的可选 Windows x64 图像插件。编译桌面程序时一起生成，将 `Canon.dll` 放在程序旁的 `plugins` 目录。在「设置 → 图像插件」中单独开关 Canon，展开这一行可调整查看帮助。停用后由其他启用的插件或 Windows WIC 接手。照片目录中的 DLL 不会作为插件加载。

## 佳能 HDR 查看帮助

在通用 V2 入口之外，`fhv_canon_assist_v1` 读取原始 10 位采样，`fhv_canon_release_v1` 在卸载前释放图形资源。宿主先显示普通预览，停留后才发送独立转换请求。默认在 SDR 屏幕按机型自动选择已优化曲线。检查不通过、解码失败、取消或资源不足时保留普通帧。该通路需要本机注册并可用的 Microsoft HEVC 视频扩展。D3D11 为可选加速，CPU 结果作为参考。

[实现细节](../../MD/佳能HDR查看帮助.md) 包括输入判定、曲线来源、线程限制、测速和缓存。`tables.cjs` 在构建时用 Node 生成 C++ 查表数据和内嵌着色器。`tests/vectors.mjs` 生成合成图和独立 JS 参考，`tests/assist.cpp` 逐值比较 CPU 及可用 GPU，检查取消和卸载，完整模式另测三种采样的 HEVC 解码、`EOS R5m2` 等 EXIF 简写与缩略图编码边缘的裁切。

## 普通预览处理范围

- 入口按 [原生接口 V2](../api.h) 导出 `fhv_version`、`fhv_probe` 和 `fhv_preview`。插件只读打开文件，返回主图的显示宽高、PQ 标记以及关联的 EXIF / XMP 区间。是否采用评级以及何时保存由宿主决定。传入局部图块时设置 `tile=1`，防止对各块独立估计亮度。
- [heif.hpp](heif.hpp) 识别 Canon 设备标记、`heix` 和主图 `grid`。按 `pitm`、`iinf`、`iloc`、`iref`、`iprp`、`idat` 读取项目，不依赖固定 ID 或媒体偏移。校验长度、图像尺寸、外部引用、区域重叠及关联。仅返回单段且与主图关联的元数据。存在重复 XMP 或媒体数据后的附加内容时不提供可写 XMP 位置。
- [canon.cpp](canon.cpp) 的探测请求先读 4 KiB，预览请求先读 96 KiB，必要时按容器结构增读。只重封请求的压缩图像项及其色彩、尺寸、旋转属性，原始文件保持不变。非佳能、受保护的项目、非网格主图、无法识别的结构、头部大于 1 MiB 或单项大于 64 MiB 时由宿主回退到系统解码。
- 内嵌预览按长边选择最小的够用尺寸。样片中 320 使用小图，800 和 1620 使用中图。实际 HEVC 解码由宿主的 WIC 回调完成。HDR 透传线性 RGBA 半浮点，SDR 优先对整幅预览调用 Windows 色调映射器。详见 [WIC 后端](../windows/README.md)。
- 超过内嵌分辨率时，HDR 适屏交给 WIC 缩放主图。SDR 优先将完整画面一次交给 `IWICBitmapToneMapper`，避免对两侧或各块独立估计亮度。按长边分两种情况处理，以下以 8192×5464 的 R5 Mark II 为例。
  - 1621–4096 像素走宿主的 WIC 主图缩放和整图色调映射。回调使用 V2 已有的 `tile` 字段，值为 `2` 时要求统一映射，不可用时宿主返回 `E_NOTIMPL`。
  - 4096 像素以上和原尺寸请求优先并行解码线性 FP16 图块，按同一比例拼接，再由插件调用同一 Windows 映射器。原尺寸一次 FP16 缓冲约 342 MiB，创建 WIC 位图时会短暂同时持有两份。最后按需缩放为目标大小。
  - SDK 未提供映射器接口、运行时不支持映射或线性解码失败时，回退到逐块直接解码 SDR、拼接和缩放。此路径保留旧系统的亮度表现。映射接口按编译时头文件和运行时 COM 能力双重检测。
- 100% 裁切只读取与视口相交的块。裁除边缘填充后按主图的 `irot` 映射到显示坐标。多块请求使用调用线程和至多一个辅助线程。内存结果由宿主调用 `CoTaskMemFree` 释放。

## 自动化验证

默认在仓库根目录运行 `pwsh -File tests/images.ps1` 即可使用合成样片。要用自己的样片，可运行以下命令。两个参数填写横拍和竖拍的 EOS R5 Mark II、8192×5464、HDR PQ HIF 样片路径。脚本从临时目录编译并加载实际 DLL，与宿主的 [WIC 实现](../windows/wic.cpp) 联测。仅以只读方式打开样片，测试不需要打开桌面 UI。

```powershell
pwsh -File native/canon/tests/test.ps1 -Landscape .\samples\landscape.HIF -Portrait .\samples\portrait.HIF
pwsh -File native/canon/tests/test.ps1 -Landscape .\samples\landscape.HIF -Portrait .\samples\portrait.HIF -SdkVersion 10.0.22621.0
```

默认选用本机最新 SDK。使用 10.0.26100.0 且系统支持映射器时，测试检查 2048、2181 和 4096 长边的统一映射，以及 5120 和原尺寸的 24 块 FP16 拼接映射，并模拟回调拒绝映射与拒绝 FP16 时的回退。使用 10.0.22621.0 编译验证旧 SDK 的 24 块 SDR 回退。

两种构建都检查错误容器拒绝、方向与元数据关联、320 / 800 / 1620 内存预览和不透明度。按 30×20 分区比较中图与高清图的通道均值，平均误差应小于 5 个 8 位色阶。另将单块、横跨四块的视口、全部 24 块的拼图与 WIC 整张解码的 FP16 结果逐字节对照。打印的耗时仅覆盖插件解码调用，实际显示器是否开启 HDR 由桌面程序单独检测。
