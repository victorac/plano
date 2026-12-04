import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` proxies the API to a running `plano open --no-browser` (port 8765).
export default defineConfig({
  plugins: [react()],
  build: { outDir: "../plano/web_dist", emptyOutDir: true, chunkSizeWarningLimit: 900 },
  server: {
    port: 5180,
    proxy: {
      "/api": {
        target: (globalThis as any).process?.env?.PLANO_API ?? "http://127.0.0.1:8765",
        // the server only accepts a local Host header
        changeOrigin: true,
      },
    },
  },
});
