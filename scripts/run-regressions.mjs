import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = path.join(root, ".regression-build");
const localTsc = path.join(root, "node_modules", "typescript", "bin", "tsc");

function fail(message) {
  console.error(`FAIL regression guard: ${message}`);
  process.exit(1);
}

rmSync(buildDir, { recursive: true, force: true });
try {
  const tscArgs = ["-p", path.join(root, "scripts", "tsconfig.regressions.json")];
  if (existsSync(localTsc)) {
    execFileSync(process.execPath, [localTsc, ...tscArgs], { cwd: root, stdio: "inherit" });
  } else {
    const command = process.platform === "win32" ? "tsc.cmd" : "tsc";
    try {
      execFileSync(command, tscArgs, { cwd: root, stdio: "inherit" });
    } catch {
      fail("TypeScript is not installed. Run npm install/npm ci first.");
    }
  }
  execFileSync(process.execPath, [path.join(buildDir, "scripts", "regression-dragdrop.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(buildDir, "scripts", "regression-playback-readiness.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "regression-direct-manager-only.mjs"), "--v1"], {
    cwd: root,
    stdio: "inherit",
  });
  const audioHook = readFileSync(path.join(root, "src", "hooks", "useAudio.ts"), "utf8");
  if (!audioHook.includes('beatgaler:audio-playing')) fail("Playback runtime stopped publishing the real HTMLAudioElement playing event.");
  const beatCard = readFileSync(path.join(root, "src", "components", "BeatCard.tsx"), "utf8");
  if (beatCard.includes("onDropArtwork")) fail("BeatCard reintroduced its own artwork drop pipeline.");
  if (!beatCard.includes('if (!interactive) return;') || !beatCard.includes('if (interactive && selectMode)')) fail("Cached presentation can mutate before authority verification.");
  const settingsPanel = readFileSync(path.join(root, "src", "components", "SettingsPanel.tsx"), "utf8");
  if (!settingsPanel.includes("setTrashItems([]);")) fail("Settings Trash must disappear immediately after permanent-delete confirmation.");
  if (!settingsPanel.includes("Deleting ${requested} beat")) fail("Settings Trash lost its non-blocking background-delete status.");
  // E58 (be37174): la papelera de Ajustes usa la del catálogo cuando la composición la aporta (trashSource) y, si no, platform.trash.
  if (!settingsPanel.includes("const remaining = await (props.trashSource ?? platform.trash).listBeats();")) fail("Settings Trash must recover real rows through the platform boundary if background deletion could not be queued.");
  if (!settingsPanel.includes('Connect to the internet before permanently emptying beat Trash.')) fail("Beat Trash can be permanently emptied offline again.");
  const emptyTrashBlock = settingsPanel.match(/const emptyTrash = \(\) => \{[\s\S]*?\n  \};/);
  if (!emptyTrashBlock) fail("Could not locate Settings emptyTrash implementation.");
  if (emptyTrashBlock[0].includes("confirm(")) fail("Beat Empty Trash reintroduced a blocking native confirmation dialog.");
  if (!emptyTrashBlock[0].includes("void (async () =>")) fail("Beat Empty Trash must enqueue/reconcile in background without blocking the click handler.");
  const cloudServer = [
    readFileSync(path.join(root, "cloud-server", "server.js"), "utf8"),
    readFileSync(path.join(root, "cloud-server", "server-core.js"), "utf8"),
  ].join("\n");
  // T25 (b52649f): el Cloud ya no sirve la papelera/INDEX legacy (library-index-publication.js eliminado). Las guardas de ese flujo
  const retiredCloudRoute = (route) => new RegExp(`app\\.(get|post|put|patch|delete)\\(\\s*["'\`]${route.replace(/[/.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).test(cloudServer);
  if (cloudServer.includes("await flushPendingTopicDeletes(account, beatgalerUserId)")) fail("Library requests must never block on physical Telegram Trash cleanup.");
  // La papelera nativa (TRASH→PURGED y limpieza física durable) vive en cloud-server/catalog/purge.js y la prueban las suites T15/faults.
  // Las subidas HTTP de medios también se retiraron (T25): Direct B es el único plano de datos, sin rutas ni parser multipart en el
  // Cloud (cloud-server/tests/t25-index-retired-runtime.test.cjs comprueba con el Cloud arrancado que responden como rutas desconocidas).
  for (const route of ["/beats/delete-topics-batch", "/transport/trash/purge", "/library/upsert", "/library/get",
    "/beats/upload", "/projects/upload", "/cloud-files/upload", "/metadata/artwork"]) {
    if (retiredCloudRoute(route)) fail(`Retired legacy Cloud route ${route} was registered again (T25).`);
  }
  const cloudDependencies = Object.keys(JSON.parse(readFileSync(path.join(root, "cloud-server", "package.json"), "utf8")).dependencies || {});
  if (cloudDependencies.some(name => /^(multer|busboy|formidable|multiparty|express-fileupload)$/.test(name))) {
    fail("The Cloud must not parse multipart media uploads: bytes travel browser <-> Telegram through Direct B.");
  }
  // T25/X1f: el INDEX de Telegram y la copia/verificación PROJECT por MASTER se retiraron de direct-transport-control.js; no deben volver.
  const directTransportControl = readFileSync(path.join(root, "cloud-server", "direct-transport-control.js"), "utf8");
  for (const retired of ['pinMasterIndexMessage', 'commitIndexCopyOnWriteWithMaster', 'verifyProjectMediaFromClient', 'copyLegacyProjectPartFromClient']) {
    if (directTransportControl.includes(retired)) fail("Retired MASTER INDEX/PROJECT transport code reappeared in direct-transport-control.js: " + retired);
  }
  if (!cloudServer.includes('telegramTransportReachable')) fail("Cloud status lost runtime Telegram reachability probing.");
  if (!cloudServer.includes('telegramPublicEdgeReachable')) fail("Connectivity must probe Telegram's public edge; a local Bot API response is not enough.");
  if (cloudServer.includes('telegramReachabilityProbe = { checkedAt:')) fail("Connectivity reintroduced a stale positive reachability cache across Wi-Fi/app restart transitions.");
  // An unauthorized installation gets a 403. For an authorized one, the status always reports whether Telegram is reachable.
  const statusRoute = cloudServer.match(/app\.get\("\/telegram\/connect\/status"[\s\S]*?\n\}\);/)?.[0] || "";
  const installationGate = cloudServer.match(/function authenticatedInstallation\([\s\S]*?\n\}/)?.[0] || "";
  if (!statusRoute.includes("authenticatedInstallation(req, res)") || !statusRoute.includes("await telegramTransportReachable()") || !/connected: true,\s+reachable,/.test(statusRoute) ||
      !/installationId !== own \|\| !linkedAt\) \{\s+res\.status\(403\)/.test(installationGate)) fail("Unlinked-vs-offline status is ambiguous again.");
  if (cloudServer.includes('TEST: MASTER missing from cloud')) fail("Production MASTER streaming still contains a hard-coded test 404 fault injection.");
} finally {
  rmSync(buildDir, { recursive: true, force: true });
}

console.log("PASS V1 regression guards");
