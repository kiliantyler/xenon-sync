import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";
import { thirdPartyLicenses } from "../third-party-licenses";

function resolveBasePath(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "/") return "/";
  if (trimmed === "./" || trimmed === ".") return "./";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

export default defineConfig({
  base: resolveBasePath(process.env.VITE_BASE_PATH),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [react(), tailwindcss(), thirdPartyLicenses("The Xenon Sync web dashboard")],
  server: {
    port: 5173,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: "vendor-tanstack", test: /node_modules[\\/]@tanstack[\\/]/ },
            { name: "vendor-radix", test: /node_modules[\\/](radix-ui|@radix-ui)[\\/]/ },
            { name: "vendor-zod", test: /node_modules[\\/]zod[\\/]/ },
            { name: "vendor-crypto", test: /node_modules[\\/]@noble[\\/]/ },
            { name: "vendor-i18n", test: /node_modules[\\/](i18next|react-i18next)[\\/]/ },
            { name: "vendor-icons", test: /node_modules[\\/]lucide-react[\\/]/ },
          ],
        },
      },
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "ui",
          environment: "happy-dom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["src/test-setup.ts"],
        },
      },
    ],
  },
});
