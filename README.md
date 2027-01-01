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
| EXIF metadata | Title and Description are optional and unpinned by default. Pinned fields stay in place across photos and show **No data** when empty. GPS appears below capture time by default. Click the coordinates to copy them. Only choosing Google Maps, Amap, Baidu Maps or OpenStreetMap sends coordinates to that service. Exposure appears on one line, e.g. `1/100 s · f/1.8 · ISO 800`. Separate fields remain available. |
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

Hover over the active **Canon V.A** badge for an explanation of tone mapping. The SDR preview targets the camera’s HDR View Assist colors. Other apps may display the original differently. Right-click the photo, choose **Convert images…** and export as SDR to keep the default preview colors in a copy. Export uses automatic optimization, so a manually adjusted preview may differ.

Right-click the selection and choose **Edit metadata** to search writable EXIF, IPTC and XMP fields. Only checked fields change. **Import GPS data** accepts either coordinate order, optional offline GCJ-02 conversion, or a CSV/GPX track interpolated at capture time. Review the WGS-84 results before writing. Both tools support HEIF, JPEG and PNG originals or XMP sidecars. **Move to** and **Copy to** include `_Selected` and `_Rejected`.

GPS imports and other metadata edits run in parallel across independent photos. The bottom bar shows progress and a processed count in both the grid and full screen. Check any failed writes separately in the status bar.

Back up originals before bulk edits. Switching targets clears the metadata undo history. Ctrl+Z undoes a metadata batch, including GPS. File transfers and **Import XMP into original** are excluded. See [metadata rules](docs/metadata.md) and the [user guide](docs/使用说明.md) in Chinese.

## Convert images

Select photos and use the toolbar, main menu or photo context menu. To convert one folder without its subfolders, use the folder context menu or the main menu. Choose JPEG, PNG or HEIF and adjust bit depth, chroma subsampling, quality and color space as available. SDR supports sRGB and Display P3. HDR uses 10-bit BT.2020 PQ HEIF. HEVC options depend on a local encoder test.

The Canon module defaults to **Match in-camera HDR View Assist colors** and counts eligible photos remaining. Only supported Canon HDR HEIF inputs going to SDR use the optimized per-camera curves and local CPU/GPU speed selection. Save next to the originals or to a chosen folder. Use `{name}`, `{ext}` and `{n}` for the original stem, source extension and sequence number. Duplicates are numbered. Originals and sidecars stay unchanged.

**Keep metadata** is always available and checked by default. JPEG, PNG and HEIF exports carry supported embedded metadata, including GPS when present. Uncheck it before sharing to omit photo metadata. Separate XMP sidecars are never merged. When a converted Canon SDR file still contains HDR previews, the viewer uses the SDR primary image.

## Updates

Setup and portable copies share preferences and use the same signed update channel. Uninstall the setup version from **Windows Settings → Apps → Installed apps**. Leave the app data option unchecked to keep shared preferences. If the About tab directs you to Microsoft Store, use the Store to check for updates.

Choose **About** at the bottom of the main menu or open **Settings → About**. The last tab shows the current version, a link to the GitHub project and the full MIT license, available offline. You can check for updates manually or turn off automatic checks, which run at startup at most once per day. Select **Download and restart** when ready. Close other instances first. The app verifies the signed manifest and the ZIP digest before it replaces its own files. It never uploads photos or EXIF to check for updates.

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
