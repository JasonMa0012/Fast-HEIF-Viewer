import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  // The desktop host is WebView2, which supports modulepreload natively.
  build: { modulePreload: { polyfill: false } },
  clearScreen: false,
  server: { watch: { ignored: ['**/src-tauri/**'] } },
})
