import { expect, test } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { SCREENS } from '../../src/design-system/screens.ts';

// Un solo sitio para colores, medidas y capas, y un aspecto que no depende del orden en que se cargan los archivos (docs/DESIGN.md).
const files = readdirSync('src', { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name).replaceAll('\\', '/')).filter((file) => /\.(css|tsx?)$/.test(file));
const text = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
const styles = files.filter((file) => file.endsWith('.css'));
const code = files.filter((file) => !file.endsWith('.css'));
const rules = (file) => text.get(file).replace(/\/\*[\s\S]*?\*\//g, '');
// El Publisher llega entero del Studio, con sus propias capas y valores de reserva.
const app = styles.filter((file) => !file.startsWith('src/features/publishing/'));

const TOKENS = 'src/design-system/tokens.css';
const SYSTEM = 'src/design-system/system.css';

test('cada hoja de estilos la importa un solo módulo', () => {
  const importers = new Map(styles.map((file) => [file, []]));
  for (const file of code) {
    for (const [, specifier] of text.get(file).matchAll(/^import\s+["'](\.[^"']+\.css)["']/gm)) {
      importers.get(path.posix.join(path.posix.dirname(file), specifier)).push(file);
    }
  }
  // La base se carga una vez por página: la app (design-system/base.ts) y el enlace compartido.
  const base = ['src/design-system/base.ts', 'src/share/main.tsx'];
  for (const [file, by] of importers) {
    if (file === TOKENS || file === SYSTEM) expect(by.filter((module) => module !== 'src/features/auth/AuthExperienceGate.tsx'), file).toEqual(base);
    else expect(by, file).toHaveLength(1);
  }
});

test('la base va antes que cualquier otro módulo de cada página', () => {
  const imports = (file) => [...readFileSync(file, 'utf8').matchAll(/^import\s+(?:[^"']*\sfrom\s+)?["'](\.[^"']+)["']/gm)].map((match) => match[1]);
  expect(imports('src/main.tsx')[0]).toBe('./design-system/base');
  for (const page of ['folders', 'gallery', 'phonePlayer']) expect(imports(`tests/visual/${page}.tsx`)[0]).toBe('../../src/design-system/base');
  expect(imports('src/share/main.tsx').slice(0, 2)).toEqual(['../design-system/tokens.css', '../design-system/system.css']);
});

test('los anchos de pantalla son los de design-system/screens.ts', () => {
  const widths = Object.values(SCREENS);
  for (const file of app) {
    for (const [, condition] of rules(file).matchAll(/@media([^{]+)\{/g)) {
      for (const [, bound, value] of condition.matchAll(/\((max|min)-width:\s*([\d.]+)px\)/g)) {
        expect(widths, `${file}: ${condition.trim()}`).toContain(bound === 'max' ? Number(value) : Number(value) - 1);
      }
    }
  }
});

test('las capas que flotan son las de tokens.css; dentro de una pieza, de -1 a 3', () => {
  const landingOrbit = 'src/features/design/LANDING/landing.css'; // sus portadas se ordenan entre sí hasta la 16: los mandos van en 30 y 31
  for (const file of app) {
    for (const [, value] of rules(file).matchAll(/z-index:\s*([^;}]+)/g)) {
      const layer = value.trim();
      const local = Number(layer) >= -1 && Number(layer) <= (file === landingOrbit ? 31 : 3);
      expect(local || /^var\(--bg-z-[a-z-]+\)$/.test(layer), `${file}: z-index ${layer}`).toBe(true);
    }
  }
});

test('ninguna variable de los tokens falta ni sobra', () => {
  const defined = new Set([...rules(TOKENS).matchAll(/(--bg-[\w-]+)\s*:/g)].map((match) => match[1]));
  const all = files.map((file) => (file.endsWith('.css') ? rules(file) : text.get(file))).join('\n');
  const used = new Set([...all.matchAll(/var\((--bg-[\w-]+)/g)].map((match) => match[1]));
  const set = new Set([...all.matchAll(/["']?(--bg-[\w-]+)["']?\s*:/g)].map((match) => match[1]));
  expect([...used].filter((name) => !set.has(name))).toEqual([]);
  expect([...defined].filter((name) => !used.has(name))).toEqual([]);
});
