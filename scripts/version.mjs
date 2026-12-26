import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const paths = {
  version: path.join(root, "VERSION"),
  packageJson: path.join(root, "package.json"),
  packageLock: path.join(root, "package-lock.json"),
};

function fail(message) {
  throw new Error(message);
}

function parseSemver(value) {
  const version = String(value ?? "").trim();
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) fail(`Invalid semantic version "${version}". Example: 0.3.0 or 0.3.0-beta.1.`);
  return {
    raw: version,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || "",
  };
}

function stablePart(value) {
  const parsed = parseSemver(value);
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

function nextPatch(value) {
  const parsed = parseSemver(value);
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

function readRequired(file) {
  if (!fs.existsSync(file)) fail(`Missing required file: ${path.relative(root, file)}`);
  return fs.readFileSync(file, "utf8");
}

function readJson(file) {
  return JSON.parse(readRequired(file));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readVersionFile() {
  return parseSemver(readRequired(paths.version)).raw;
}

function writeVersionFile(version) {
  fs.writeFileSync(paths.version, `${parseSemver(version).raw}\n`, "utf8");
}

function resolveRequestedVersion(input, channel, currentVersion) {
  let base = input === "bump" ? nextPatch(currentVersion) : input;
  parseSemver(base);

  const normalizedChannel = String(channel || "").toLowerCase();
  if (!normalizedChannel) return parseSemver(base).raw;

  if (normalizedChannel === "stable") return stablePart(base);
  if (normalizedChannel === "beta") {
    const parsed = parseSemver(base);
    if (parsed.prerelease) {
      if (!/^beta(?:\.|$)/i.test(parsed.prerelease)) {
        fail(`Beta mode requires a beta prerelease, received: ${base}`);
      }
      return parsed.raw;
    }
    return `${stablePart(base)}-beta.1`;
  }

  fail(`Unknown channel "${channel}". Use beta or stable.`);
}

function sync(version) {
  const nextVersion = parseSemver(version).raw;

  // Validate/read everything first so a bad source file cannot leave a half-written version update.
  const packageJson = readJson(paths.packageJson);
  const packageLock = readJson(paths.packageLock);

  if (!packageLock.packages?.[""]) fail('package-lock.json does not contain packages[""].');

  packageJson.version = nextVersion;
  packageLock.version = nextVersion;
  packageLock.packages[""].version = nextVersion;
  writeVersionFile(nextVersion);
  writeJson(paths.packageJson, packageJson);
  writeJson(paths.packageLock, packageLock);

  console.log(`BeatGaler version synced: ${nextVersion}`);
}

function currentVersions() {
  const packageJson = readJson(paths.packageJson);
  const packageLock = readJson(paths.packageLock);

  return {
    VERSION: readVersionFile(),
    "package.json": packageJson.version,
    "package-lock.json": packageLock.version,
    "package-lock root": packageLock.packages?.[""]?.version,
  };
}

function check() {
  const versions = currentVersions();
  const expected = versions.VERSION;
  const versionKeys = [
    "package.json",
    "package-lock.json",
    "package-lock root",
  ];
  const mismatches = versionKeys.filter((key) => versions[key] !== expected);

  for (const key of ["VERSION", ...versionKeys]) console.log(`${key}: ${versions[key] ?? "MISSING"}`);

  if (mismatches.length) {
    const details = mismatches.map((key) => `${key}=${versions[key] ?? "MISSING"}`);
    fail(`Version mismatch. VERSION is the source of truth (${expected}): ${details.join(", ")}`);
  }

  console.log(`PASS version guard: VERSION is the single source of truth (${expected}).`);
}

function help() {
  console.log(`\nBeatGaler version manager — VERSION is the source of truth\n\nCommands:\n  npm run version:show\n  npm run version:check\n  npm run version:sync\n  npm run version:set -- 0.3.1 beta\n  npm run version:set -- 0.3.1 stable\n  npm run version:set -- 0.3.1-beta.2 beta\n  npm run version:bump -- beta\n  npm run version:bump -- stable\n\nExamples:\n  0.3.1 + beta   -> 0.3.1-beta.1\n  0.3.1 + stable -> 0.3.1\n`);
}

const [mode = "help", ...args] = process.argv.slice(2);

switch (mode) {
  case "help":
  case "--help":
  case "-h":
    help();
    break;
  case "show":
    console.log(readVersionFile());
    break;
  case "check":
    check();
    break;
  case "sync":
    sync(readVersionFile());
    break;
  case "set": {
    if (!args[0]) fail("Missing version. Example: npm run version:set -- 0.3.1 beta");
    const current = readVersionFile();
    const requested = resolveRequestedVersion(args[0], args[1], current);
    sync(requested);
    break;
  }
  case "bump-patch": {
    const current = readVersionFile();
    const requested = resolveRequestedVersion("bump", args[0] || "stable", current);
    sync(requested);
    break;
  }
  default:
    fail(`Unknown version command "${mode}". Run: node scripts/version.mjs help`);
}
