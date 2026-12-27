// vite.config.ts — Phase 0 migration from vite.config.js
// Added: `@/*` path alias (plan 0.2)
// Preserved: all original behavior (proxy, sentry, visualizer, build options)
import { defineConfig } from "vite";
import type { Plugin, PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { visualizer } from "rollup-plugin-visualizer";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { productionApiMarker } from "./scripts/verify-production-api";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// PWA cache busting: emit /sw.js from sw.template.js with the build version
// stamped in. Without this, the service worker kept serving caches from the
// build a returning user first visited — stale bundles after every deploy.
function serviceWorkerCacheBustingPlugin(): Plugin {
  const version =
    process.env.VERCEL_GIT_COMMIT_SHA || `local-${Date.now().toString(36)}`;
  let releaseMarker = "";
  return {
    name: "clinic-sw-cache-busting",
    apply: "build",
    configResolved(config) {
      releaseMarker = productionApiMarker(
        process.env.VERCEL_ENV,
        version,
        config.env.VITE_API_BASE_URL,
        config.define?.["import.meta.env.VITE_API_BASE_URL"],
      );
    },
    generateBundle() {
      const template = fs.readFileSync(
        path.resolve(__dirname, "sw.template.js"),
        "utf8",
      );
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: releaseMarker + template.replaceAll("__SW_BUILD_VERSION__", version),
      });
    },
  };
}

const apiProxyTarget = process.env.VITE_PROXY_TARGET || process.env.BACKEND_URL || "http://localhost:18000";
const wsProxyTarget =
  process.env.VITE_WS_PROXY_TARGET ||
  apiProxyTarget.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");

// Sentry Vite plugin — optional. Only enabled when:
// 1. @sentry/vite-plugin is installed (run: npm install --save-dev @sentry/vite-plugin)
// 2. SENTRY_AUTH_TOKEN env var is set (CI only)
// 3. VITE_SENTRY_DSN env var is set
// In dev without these, sentryPlugin is an empty array — Vite proceeds normally.
// (Module shape declared in types/declarations.node.d.ts — the package is
// deliberately not a dependency.)
let sentryPlugin: Plugin[] = [];
if (process.env.SENTRY_AUTH_TOKEN && process.env.VITE_SENTRY_DSN) {
  try {
    const { sentryVitePlugin } = await import("@sentry/vite-plugin");
    sentryPlugin = [
      sentryVitePlugin({
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        authToken: process.env.SENTRY_AUTH_TOKEN,
        release: { name: process.env.VITE_APP_VERSION || undefined },
        // Upload source maps only — do NOT inject a new SDK init here,
        // we initialize Sentry ourselves in src/services/sentry.js.
        applicationKey: 'clinic-frontend',
      }),
    ];
  } catch {
    console.warn("[vite.config] @sentry/vite-plugin not installed — skipping source map upload. Install with: npm install --save-dev @sentry/vite-plugin");
  }
}

function createPlugins(enableBundleVisualizer: boolean, enableNitro: boolean): PluginOption[] {
  const plugins: PluginOption[] = [
    ...(enableNitro ? [nitro()] : []),
    react(),
    ...sentryPlugin,
    serviceWorkerCacheBustingPlugin(),
  ];

  if (enableNitro && process.env.VERCEL === "1") {
    // Nitro renders the indexable catalog separately from this Vite fallback.
    plugins.push({
      name: "clinic-vercel-spa-noindex",
      apply: "build",
      transformIndexHtml() {
        return [{
          tag: "meta",
          attrs: { name: "robots", content: "noindex, nofollow" },
          injectTo: "head",
        }];
      },
    });
  }

  if (enableBundleVisualizer) {
    plugins.push(
      // rollup-plugin-visualizer returns a rollup.Plugin. Runtime-compatible
      // with Vite, but its standalone rollup typings differ from Vite's
      // bundled rollup typings (resolveId assertions vs attributes), so the
      // assertion is type-level only.
      visualizer({
        filename: "dist/bundle-visualizer.html",
        template: "treemap",
        gzipSize: true,
        brotliSize: true,
        open: false,
      }) as unknown as Plugin,
    );
  }

  return plugins;
}

export default defineConfig(({ command, mode }) => ({
  // Strip diagnostics from built chunks only. Keep the dev server console intact.
  esbuild: command === 'build' ? { drop: ['console', 'debugger'] } : {},
  plugins: createPlugins(
    mode === "analyze" ||
      process.env.ANALYZE_BUNDLE === "true" ||
      process.env.VITE_BUNDLE_ANALYZE === "true",
    mode === "ssr",
  ),
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    host: '0.0.0.0',
    strictPort: false,
    hmr: false,
    watch: {
      usePolling: true,
      interval: 1000
    },
    allowedHosts: true,
    proxy: {
      // HTTP API -> target backend (overridable for isolated restore rehearsal)
      "/api": {
        target: apiProxyTarget,
        changeOrigin: true,
        secure: false,
      },
      // WebSocket -> target backend (overridable for isolated restore rehearsal)
      "/ws": {
        target: wsProxyTarget,
        ws: true,
        changeOrigin: true,
        secure: false,
      },
    },
  },
  build: {
    // Увеличиваем лимит для больших файлов (vendor чанк может быть большим)
    chunkSizeWarningLimit: 1500,
    minify: 'esbuild',
    // audit/phase-final, BS-63: manualChunks splits vendor bundle.
    // Previously all vendor code landed in one chunk via Vite's default
    // heuristic. recharts (300KB+) was eagerly imported in CashierPanel;
    // react-markdown was eagerly imported in ChatWindow. Now each major
    // vendor lib gets its own chunk, loaded only when the route that
    // needs it is visited.
    rollupOptions: {
      output: {
        manualChunks(id) {
          const modulePath = id.replaceAll('\\', '/');
          const inPackage = (name: string) => modulePath.includes(`/node_modules/${name}/`);

          // Keep shared React/clsx modules out of optional route chunks.
          if (['react', 'react-dom', 'react-router-dom', 'clsx'].some(inPackage)) return 'react-vendor';
          if (inPackage('recharts')) return 'recharts';
          if (inPackage('@sentry/react')) return 'sentry';
          if (inPackage('react-markdown')) return 'markdown';
          if (inPackage('i18next') || inPackage('react-i18next')) return 'i18n';
        },
      },
    },
    // audit/phase-7, BS-46: gate source maps on Sentry env vars.
    // Previously `sourcemap: true` was always on, but the inline comment
    // claimed ".map files are hidden behind source map upload via
    // @sentry/vite plugin (no .map files served to clients)" — that was
    // only true when BOTH SENTRY_AUTH_TOKEN and VITE_SENTRY_DSN were set.
    // Local builds, staging without Sentry, or any build without those
    // env vars emitted .map files into dist/ and nginx served them as
    // static assets (per docker/nginx.conf), leaking original source code.
    // 'hidden' emits .map files but does not reference them in the bundle
    // output, so they are never served to clients. The Sentry plugin
    // (when enabled) still uploads them for de-minification.
    sourcemap: (process.env.SENTRY_AUTH_TOKEN && process.env.VITE_SENTRY_DSN)
      ? 'hidden'
      : false
  },
  // PWA настройки
  define: {
    // audit/phase-7, BS-47: VAPID public key for web push notifications.
    // Previously used Create-React-App convention `REACT_APP_VAPID_PUBLIC_KEY`
    // via `define` polyfill — Vite uses `VITE_` prefix and exposes via
    // `import.meta.env.VITE_*`. The `define` polyfill worked but was
    // undocumented; engineers setting up the project didn't know to set
    // `REACT_APP_VAPID_PUBLIC_KEY` (it wasn't in .env.example).
    // Now uses VITE_VAPID_PUBLIC_KEY with fallback to legacy var for
    // backward compat during migration. Consumers (pwa.ts, MobileNotifications)
    // migrated to import.meta.env.VITE_VAPID_PUBLIC_KEY in the same commit.
    'process.env.REACT_APP_VAPID_PUBLIC_KEY': JSON.stringify(
      process.env.VITE_VAPID_PUBLIC_KEY || process.env.REACT_APP_VAPID_PUBLIC_KEY || ''
    ),
  }
}));
