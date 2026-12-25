import { test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

// Las guardas de seguridad (scripts/regression-*.mjs) también se ejecutan sueltas: cada una es un programa que falla solo.
const scripts = path.resolve('scripts');
for (const file of readdirSync(scripts).filter((name) => /^regression-.*\.mjs$/.test(name))) {
  test(file, () => { execFileSync(process.execPath, [path.join(scripts, file), '--v1'], { stdio: 'pipe' }); });
}
