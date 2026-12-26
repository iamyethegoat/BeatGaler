import { defineConfig } from "vitest/config";

// El único corredor de pruebas de la Web. Dos entornos: el de navegador simulado y el de Node (lógica, herramientas y guardas).
export default defineConfig({
  test: {
    projects: [
      { extends: "./vite.config.ts", test: { name: "navegador", environment: "jsdom", include: ["tests/{component-dom,integration}/**/*.test.{ts,tsx}"] } },
      { extends: "./vite.config.ts", test: { name: "node", environment: "node", include: ["tests/{unit,node}/**/*.test.{ts,mjs}"], testTimeout: 60_000 } },
    ],
  },
});
