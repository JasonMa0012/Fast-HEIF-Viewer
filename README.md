# Fast HEIF Viewer

**English** · [简体中文](README.zh-CN.md) · [Windows x64 releases](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases) · [Portable ZIP](https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases/latest/download/FastHeifViewer.zip)

A Windows photo browser built for culling Canon HDR PQ HIF files. Browse a folder, compare exposures, rate a burst and send your picks to an editor. No catalog import or account is required.

## Getting started

1. Run the **`_x64-setup.exe`** file from the release assets to install for your Windows account. Setup adds a Start menu shortcut and offers an optional desktop shortcut. For portable use, extract **FastHeifViewer.zip** into a separate writable folder and keep `plugins/Canon.dll` in place.
2. Launch from Start or run **FastHeifViewer.exe**. Pick a folder from the application menu or pass a folder or image path on the command line.
3. In the grid, hold **Ctrl** and scroll up for larger thumbnails or down for smaller ones. The slider at the bottom shows the saved row height.
4. Double-click for full screen, click to switch between Fit and 100%, and drag to pan. The first full-screen wheel gesture offers zoom (default) or photo navigation. Change it in Settings → General. The bottom bar includes ratings and color labels. Use the arrow keys to navigate, **1–5** for stars and **0** to clear a rating. Use the right panel to filter your picks.

### What you need

- Windows 11 x64 with Microsoft Edge WebView2 Runtime. Neither build requires Node, Rust, Python or Visual Studio.
- HEIF Image Extensions and a compatible HEVC decoder for HEVC-encoded HIF/HEIC files. RAW previews depend on the installed Windows Imaging Component codecs. Other files use the Explorer thumbnail or file icon.
- For HDR output, enable HDR in Windows on a supported display with a compatible graphics driver. SDR displays use tone mapping. No proprietary codec, Adobe software or camera SDK is bundled.

## Working with photos

| Area | Features |
| --- | --- |
| Browse | Folder tree, favorites, searchable metadata fields grouped by type, embedded Canon previews and pixel-level zoom. XMP sidecars stay out of the grid and filters |
| Canon HDR View Assist | Supported Canon HDR PQ photos appear immediately on SDR displays, then switch to an optimized preview based on the camera and peak code. The Canon V.A badge lights up when the preview uses View Assist. The status bar shows the curve and peak. In **Settings → Image plugins**, toggle each plugin independently or expand Canon to adjust the camera, curve, peak, CPU threads and display scope. Requires the Microsoft HEVC Video Extensions. Other cameras keep their usual previews. |
| Performance | Concurrency and prefetch depth adapt to load times and scrolling speed. **Settings → Performance & cache** offers manual controls, drive limits, a memory budget and disk cache options. Previews and indexes default to the system temporary folder |
| Full-screen background | In **Settings → General**, choose Black, Near black (default), Dark gray, Medium gray or Light gray. Each has a matching bottom bar, text and controls independent of the app theme |
| Interface | Set interface scale (75–150%) and text size (80–150%) separately in **Settings → General**. Ctrl +/− adjusts text and Ctrl 0 resets text size. Photos retain pixel accuracy in 1:1 view |
| Selection | Hold Shift and use the arrow keys to extend or shrink a selection. Right-click selected photos, a folder or empty grid space and choose **Show in File Explorer** |
| Cull | The RGB histogram uses a 0–255 scale in SDR. It shows nits and EV only when HDR is enabled on the current display and the photo provides an HDR preview. Filter by rating, color label, file type, orientation and camera settings |
| Organize | Drag to Explorer or another app. Drop on a folder inside the viewer to choose copy or move, then rename, skip or replace collisions |
| Edit | Right-click **Run** to reveal files in Explorer, launch Photoshop or open Camera Raw. External editors are optional. HIF to Camera Raw requires a separate HIFtoACR installation and confirmation to create a JXL copy |
| Language | Follows Windows preferences across 11 languages. Override in **Settings → General** |

**Browsing and changing the write target leave photos and sidecars untouched.** The right panel defaults to **Write to original** for supported HEIF and JPEG photos. Choose **Write to XMP** for RAW photos or to keep originals unchanged. Manual edits update only the selected target. To copy ratings and labels from an existing sidecar, choose **Import XMP into original** from the menu.

Back up originals before bulk edits. Switching targets clears the metadata undo history. File transfers and explicit imports cannot be undone in the viewer. See [metadata rules](docs/metadata.md) and the [user guide](docs/使用说明.md) in Chinese.

## Updates

Setup and portable copies share preferences and use the same signed update channel. Uninstall the setup version from **Windows Settings → Apps → Installed apps**. Leave the app data option unchecked to keep shared preferences. If the update panel directs you to Microsoft Store, use the Store to check for updates.

**Settings → Updates** checks automatically at most once per day at startup. You can turn this off or check manually. Select **Download and restart** when ready. Close other instances first. The app verifies the signed manifest and the ZIP digest before it replaces its own files. It never uploads photos or EXIF to check for updates.

For Windows region **China**, the viewer tries GitHub accelerators first and GitHub directly last. Elsewhere it starts with GitHub. The check uses Windows PowerShell and the system proxy. See [update routes and release signing](docs/releases.md) for network access and recovery instructions.

## Development

Use Node.js 24, npm, stable Rust with the x64 MSVC toolchain and Clippy, Visual Studio 2022 C++ desktop tools, Windows SDK 10.0.26100 or newer, and PowerShell 7.

```powershell
.\_Init.bat
.\_Build_And_Run.bat
.\_Release.bat
```

The scripts install locked dependencies and run checks, start the development app, and build the NSIS installer and portable ZIP under `out/`, respectively. See [release instructions](docs/releases.md) for the separate unsigned MSIX preview. [Windows CI](.github/workflows/windows.yml) uses synthetic fixtures. Run `npm run verify` from `apps/desktop` on a Windows desktop with HEIF and HEVC support for the extended suite. [Testing](docs/testing.md) · [WIC backend](native/windows/README.md) · [Canon preview plugin](native/canon/README.md).

## License

[MIT](LICENSE) for this project's code. Dependencies retain their [own licenses](THIRD_PARTY_NOTICES.txt). Canon, Photoshop and Camera Raw are referenced to describe compatibility. This project is independent of Canon, Adobe and Microsoft.
