import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      output: {
        manualChunks: {
          echarts: ["echarts"],
          "react-vendor": ["react", "react-dom", "react-router-dom"],
          icons: ["@fluentui/react-icons"],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target:
          (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITE_API_TARGET ||
          "http://127.0.0.1:7575",
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
