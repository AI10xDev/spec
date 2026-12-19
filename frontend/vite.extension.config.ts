import { readFileSync } from "node:fs"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

export default defineConfig({
  base: "./",
  publicDir: "extension",
  plugins: [react(), {
    name: "spec-extension-entry",
    transformIndexHtml: { order: "pre", handler: (html) => html.replace("/src/main.tsx", "/src/extension-main.tsx") },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "output-window.html", source: readFileSync(new URL("./public/output-window.html", import.meta.url)) })
    },
  }],
  build: { outDir: "dist-extension", emptyOutDir: true, sourcemap: false },
})
