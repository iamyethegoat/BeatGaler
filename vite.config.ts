import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineConfig, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react";


function findPackageRoot(entryPath: string, expectedName: string): string {
  let current = path.dirname(entryPath);
  for (let depth = 0; depth < 12; depth += 1) {
    const manifestPath = path.join(current, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.name === expectedName) return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Could not locate ${expectedName} package root.`);
}

const requireFromRoot = createRequire(import.meta.url);
const webEntry = requireFromRoot.resolve("@mtcute/web");
const webRoot = findPackageRoot(webEntry, "@mtcute/web");
const requireFromWeb = createRequire(pathToFileURL(path.join(webRoot, "package.json")));
const coreEntry = requireFromWeb.resolve("@mtcute/core");
const coreRoot = findPackageRoot(coreEntry, "@mtcute/core");

function requiredCoreFile(...parts: string[]): string {
  const full = path.join(coreRoot, ...parts);
  if (!existsSync(full)) throw new Error(`Missing published @mtcute/core file: ${parts.join("/")}`);
  return full;
}

function productiveTrustBoundaryPlugin() {
  // Cloud-origin policy intentionally lives in webSession so Vite serve
  // and Vite build execute the same resolver. This build-only plugin remains for
  // the unrelated ID3 JavaScript trust boundary.
  const legacyId3Cdn = ["https://cdn.jsdelivr.net/npm/", "jsmediatags@3.9.5/dist/jsmediatags.min.js"].join("");

  return {
    name: "beatgaler-productive-trust-boundary",
    apply: "build" as const,
    enforce: "pre" as const,
    renderChunk(code: string) {
      // Defense in depth: no legacy remote parser URL is allowed in an emitted
      // JavaScript chunk, even as dead text. If an upstream transform ever
      // reintroduces it, replace the URL with a non-network sentinel; the
      // post-build regression additionally asserts the forbidden host is absent.
      if (!code.includes(legacyId3Cdn)) return null;
      return { code: code.split(legacyId3Cdn).join("about:blank#beatgaler-local-id3"), map: null };
    },
  };
}

// The links /p/<token> and /l/<token>, and a purchase /o/<token>, open the share entry, as nginx does in production (deploy/web/beatgaler.com.conf).
const SHARE_PATH_RE = /^\/[plo]\//;
function shareEntryRewrite(): Plugin {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    if (req.url && SHARE_PATH_RE.test(req.url)) req.url = "/share.html";
    next();
  };
  return {
    name: "beatgaler-share-entry",
    configureServer(server) { server.middlewares.use(rewrite); },
    configurePreviewServer(server) { server.middlewares.use(rewrite); },
  };
}

// Same-origin proxy of the dev and preview servers to the local Cloud (/beatgaler-api).
const cloudProxy = () => ({
  "/beatgaler-api": {
    target: process.env.STAGE1_CLOUD_URL || "http://127.0.0.1:4000",
    changeOrigin: true,
    rewrite: (requestPath: string) => requestPath.replace(/^\/beatgaler-api/, ""),
  },
});

export default defineConfig(async () => ({
  plugins: [productiveTrustBoundaryPlugin(), shareEntryRewrite(), react()],
  base: "/",
  clearScreen: false,
  resolve: {
    alias: [
      { find: "__beatgaler_mtcute_authorization__", replacement: requiredCoreFile("network", "authorization.js") },
      { find: "__beatgaler_mtcute_utils__", replacement: requiredCoreFile("utils.js") },
    ],
  },
  optimizeDeps: {
    exclude: ["@mtcute/wasm"],
    // Solo se alcanzan desde un trabajo en segundo plano cargado bajo demanda: sin declararlas, el servidor de desarrollo
    // las descubre a mitad de uso y recarga la página.
    include: ["mediabunny", "@mediabunny/mp3-encoder", "onnxruntime-web/wasm"],
  },
  server: {
    port: 1420,
    strictPort: true,
    proxy: cloudProxy(),
    watch: {
      ignored: [
        // Packaged runtimes are not Web sources. Watching their tens of
        // thousands of files can starve the same-process auth proxy on Windows.
        "**/runtime/**",
        "**/.vs/**",
        "**/node_modules/**",
        // tmp/ holds LAB state, Chrome profiles and probe output (never Web sources): a probe writing there must
        // not wake the watcher and starve the auth proxy (M1, 2026-12-16).
        "**/tmp/**"
      ],
    },
  },
  preview: {
    proxy: cloudProxy(),
  },
  // Every Worker is one classic script. The MP3 encoder carries an import() that only Node uses: it goes inside, not in a file of its own.
  worker: { rollupOptions: { output: { inlineDynamicImports: true } } },
  build: {
    // Web transport dependencies use native BigInt.
    target: "es2020",
    // Two pages: the app and the light page of a shared link (share.html, without the gallery or a session).
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL("index.html", import.meta.url)),
        share: fileURLToPath(new URL("share.html", import.meta.url)),
      },
    },
  },
}));
