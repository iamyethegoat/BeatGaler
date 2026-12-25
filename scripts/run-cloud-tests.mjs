#!/usr/bin/env node
// Runner de pruebas del Cloud (cloud-server/tests, nivel superior; el catálogo tiene su arnés scripts/catalog-check.cjs).
//
//   node scripts/run-cloud-tests.mjs                 unitarias: *.test.cjs|*.test.mjs|*.runner.cjs, sin DB ni red externa
//   node scripts/run-cloud-tests.mjs --integration   *.integration.cjs contra un PostgreSQL EFÍMERO verificado:
//       BEATGALER_CLOUD_TEST_ADMIN_URL        postgres:// en loopback (superusuario de la instancia desechable)
//       BEATGALER_CLOUD_TEST_INSTANCE_ID      id aleatorio ^bgct-[a-z0-9-]{16,}$ que quien levantó la instancia escribió en
//                                             bg_test_lab.lab_identity(instance_id) de la base de administración.
//     Sin ese centinela no se crea ni se toca nada (también con CI=true): una base real nunca lo tiene.
//   --grupo <i>/<n>   solo la parte i de n: CI reparte así la integración entre trabajos en paralelo
//   --list            muestra la selección sin ejecutar
//   --out <dir>   directorio de los logs COMPLETOS (stdout+stderr) de los archivos que fallan; por defecto <TEMP>/beatgaler-cloud-tests/logs
//
// Seguridad: un proceso por archivo con entorno por allowlist (nunca hereda credenciales), cwd en la raíz del repo, precargas
// catalog-net-guard (solo loopback), no-dotenv (dotenv inerte) y pg-port-guard (ningún puerto PostgreSQL salvo la instancia
// verificada en --integration), AWS sin configuración, diagnósticos Direct fuera del árbol versionado. Se niega si cloud-server/
// contiene credenciales/estado locales (helpers/local-secret-files.cjs). `postgres-live.integration.cjs` nunca se ejecuta.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";


const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(root, "cloud-server", "tests");
const helpers = path.join(testsDir, "helpers");
const PRELOADS = ["catalog-net-guard.cjs", "no-dotenv.cjs", "pg-port-guard.cjs"].map((f) => path.join(helpers, f));
const requireHere = createRequire(import.meta.url);
const { findLocalSecretFiles, REFUSAL_HELP } = requireHere(path.join(helpers, "local-secret-files.cjs"));
const argv = process.argv.slice(2);
const args = new Set(argv);
const outIdx = argv.indexOf("--out");
const outDir = path.resolve(outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : path.join(os.tmpdir(), "beatgaler-cloud-tests", "logs"));
const integration = args.has("--integration");
// Las guardas del laboratorio PG solo hacen falta con --integration (la ejecución unitaria no las carga).
const { LabRefusal, adminTarget, withAdmin, verifySentinel } = integration ? requireHere("./cloud-test-pg.cjs") : {};
const listOnly = args.has("--list");

// Segundos de las pruebas más largas, para repartir los grupos por igual. Un valor viejo solo desequilibra, no quita pruebas.
const SECONDS = { "corte-accounts-load.integration.cjs": 114, "identity-installations-cloud.integration.cjs": 38, "identity-golden-postgres.integration.cjs": 23,
  "account-e5-characterization.integration.cjs": 20, "identity-store-cross-process.integration.cjs": 16, "account-tombstone-postgres.integration.cjs": 13 };
const NEVER = new Set(["postgres-live.integration.cjs"]);
const ADMIN_URL_VARS = ["BEATGALER_STEP1_TEST_ADMIN_URL", "BEATGALER_STEP2_TEST_ADMIN_URL", "BILLING_CHECKOUT_TEST_ADMIN_URL",
  "BILLING_LIFECYCLE_TEST_ADMIN_URL", "BILLING_RECONCILIATION_TEST_ADMIN_URL",
  "BILLING_MIGRATION_TEST_ADMIN_URL", "BILLING_WEBHOOK_TEST_ADMIN_URL"];
const ENV_ALLOW = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT", "TEMP", "TMP",
  "TMPDIR", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "TZ",
  "CI", "GITHUB_ACTIONS"];

function select() {
  const wanted = integration ? /\.integration\.cjs$/ : /(\.test\.(cjs|mjs)|\.runner\.cjs)$/;
  return group(readdirSync(testsDir).filter((f) => wanted.test(f) && !NEVER.has(f)).sort());
}

// Cada archivo cae en un grupo y solo en uno: de más largo a más corto, al grupo que menos lleva.
function group(files) {
  const at = argv.indexOf("--grupo");
  if (at < 0) return files;
  const [, index, count] = /^([1-9])\/([1-9])$/.exec(argv[at + 1] || "") || [];
  if (!index || Number(index) > Number(count)) fail("--grupo espera <i>/<n>, por ejemplo 1/3.");
  const seconds = (f) => SECONDS[f] || 4;
  const groups = Array.from({ length: Number(count) }, () => ({ files: [], total: 0 }));
  for (const f of [...files].sort((a, b) => seconds(b) - seconds(a))) {
    const lightest = groups.reduce((a, b) => (b.total < a.total ? b : a));
    lightest.files.push(f);
    lightest.total += seconds(f);
  }
  return groups[Number(index) - 1].files.sort();
}

function baseEnv(extra = {}) {
  const env = {};
  for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
  const scratch = path.join(os.tmpdir(), "beatgaler-cloud-tests");
  mkdirSync(path.join(scratch, "diag"), { recursive: true });
  return {
    ...env,
    NODE_ENV: "test",
    // NODE_OPTIONS trata «\» como escape dentro de comillas: rutas con «/» (válidas también en Windows).
    NODE_OPTIONS: PRELOADS.map((p) => `--require "${p.split(path.sep).join("/")}"`).join(" "),
    CATALOG_NET_POLICY: "loopback",
    DIRECT_DIAGNOSTICS_DIR: path.join(scratch, "diag"),
    AWS_CONFIG_FILE: path.join(scratch, "no-aws-config"),
    AWS_SHARED_CREDENTIALS_FILE: path.join(scratch, "no-aws-credentials"),
    AWS_EC2_METADATA_DISABLED: "true",
    ...extra,
  };
}

function fail(message) {
  console.error(`run-cloud-tests: ${message}`);
  process.exit(2);
}

function runFile(file, env, timeoutMs) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(testsDir, file)], { cwd: root, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const ok = r.status === 0 && !r.error;
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${file} (${secs}s)${r.error ? ` — ${r.error.code || r.error.message}` : ""}`);
  if (!ok) {
    console.log(out.trim().split(/\r?\n/).slice(-25).map((l) => `    ${l}`).join("\n"));
    try {
      mkdirSync(outDir, { recursive: true });
      const logPath = path.join(outDir, `${file.replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
      writeFileSync(logPath, `${out}${r.error ? `\n[runner] ${r.error.code || r.error.message}\n` : ""}`);
      console.log(`    log completo: ${logPath}`);
    } catch (e) { console.log(`    no se pudo guardar el log: ${e.message}`); }
  }
  return ok;
}

async function main() {
  const secrets = findLocalSecretFiles(root);
  if (secrets.length && !listOnly) fail(`este checkout contiene archivos locales con credenciales o estado real (${secrets.length}; no se leen ni se muestran).\n${REFUSAL_HELP}`);
  for (const preload of PRELOADS) if (!existsSync(preload)) fail(`falta la precarga ${path.relative(root, preload)}`);
  const files = select();
  if (listOnly) { console.log(files.join("\n")); return; }
  console.log(`run-cloud-tests: ${files.length} archivos (${integration ? "integración PostgreSQL efímero" : "unitarios"})`);
  const failed = [];
  if (!integration) {
    for (const f of files) if (!runFile(f, baseEnv(), 300_000)) failed.push(f);
  } else {
    const target = adminTarget(process.env);
    const admin = (fn) => withAdmin(root, { connectionString: target.url.toString() }, fn);
    await admin((client) => verifySentinel(client, target));
    const runId = `${process.pid}_${Date.now().toString(36)}`;
    const created = [];
    const pgAllow = `${target.url.hostname}:${target.port}`;
    try {
      for (const [i, f] of files.entries()) {
        const db = `bgct_${runId}_${i}`.toLowerCase();
        await admin((c) => c.query(`CREATE DATABASE "${db}"`));
        created.push(db);
        const dbUrl = new URL(target.url); dbUrl.pathname = `/${db}`;
        const extra = { DATABASE_URL: dbUrl.toString(), BEATGALER_ALLOW_DESTRUCTIVE_PG_TEST: "true", BEATGALER_TEST_PG_ALLOW: pgAllow };
        for (const k of ADMIN_URL_VARS) extra[k] = target.url.toString();
        if (!runFile(f, baseEnv(extra), 600_000)) failed.push(f);
      }
    } finally {
      // Solo se borran las bases creadas por esta ejecución.
      await admin(async (c) => { for (const db of created) await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => {}); }).catch(() => {});
    }
  }
  console.log(`run-cloud-tests: ${files.length - failed.length}/${files.length} PASS${failed.length ? ` · FAIL: ${failed.join(", ")}` : ""}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((error) => {
  if (LabRefusal && error instanceof LabRefusal) fail(error.message);
  console.error(`run-cloud-tests: ${error.message}`);
  process.exitCode = 1;
});
