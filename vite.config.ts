import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const offline = process.env.ETF_OFFLINE_VERIFY === "1";

export default defineConfig(({ isSsrBuild }) => ({
  envDir: offline ? false : undefined,
  base: process.env.VITE_BASE_PATH ?? "/",
  plugins: [react()],
  build: isSsrBuild ? { copyPublicDir: false } : {
    outDir: offline ? ".shadow/offline-dist" : "dist",
    rollupOptions: {
      output: {
        manualChunks: {
          charts: ["recharts"],
          icons: ["lucide-react"]
        }
      }
    }
  },
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "tests/**/*.test.ts"]
  }
}));
