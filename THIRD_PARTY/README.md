# Third-party notices

The portable ZIP includes [THIRD_PARTY_NOTICES.txt](../THIRD_PARTY_NOTICES.txt). The files here supply notices missing from individual packages and notices for native components.

After installing the locked dependencies, run `npm run notices` in `apps/desktop` and review the diff. The generator runs offline. `npm run notices:check` compares the generated text to the checked-in copy and runs before packaging.

The inventory covers the Windows x64 MSVC Cargo graph with normal dependency edges and the production npm lock entries. Build tools, procedural macros, test dependencies and TypeScript declarations are excluded. A dependency may be listed even if the linker removed all of its code. The file includes a source download for each unmodified MPL-2.0 package.

| Input | Origin |
| --- | --- |
| `WebView2-1.0.3800.47.txt` | [Microsoft.Web.WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47), LICENSE.txt and NOTICE.txt. The generator compares the static loader bundled with webview2-com-sys to the SHA-256 of the SDK’s `build/native/x64/WebView2LoaderStatic.lib`. |
| `webview2-rs-0.39.1.txt` | [Workspace license](https://github.com/wravery/webview2-rs/blob/edc2caf886175ccaebe86078c9cfe1ae2a187328/LICENSE) at the commit identified in the two Rust binding packages. |
| `msvc-stl-17.14.txt` | [Microsoft C++ Standard Library license](https://github.com/microsoft/STL/blob/vs-2022-17.14/LICENSE.txt) for the VS 2022 17.14 toolset. |
| `rust-std.txt` | [Rust MIT license](https://github.com/rust-lang/rust/blob/master/LICENSE-MIT), standard library attributions and Unicode data license from the Rust toolchain’s `share/doc/rust/COPYRIGHT-library.html` and `share/doc/rust/licenses`. |

Review these files when changing the compiler, target or WebView2 SDK. Keep the Microsoft WebView2 loader SDK separate from the WebView2 Runtime already installed on Windows. The project uses system image codecs and does not ship the runtime, codec installers or external photo editors.
