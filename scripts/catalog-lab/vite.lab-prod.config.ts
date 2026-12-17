// LAB only: production bundle that keeps the LAB's fake Direct B port (catalogLibraryProvider reads it only in dev).
import { mergeConfig, type ConfigEnv } from "vite";
import base from "../../vite.config";

export default async (env: ConfigEnv) => mergeConfig(await (base as (e: ConfigEnv) => Promise<object>)(env), {
  plugins: [{
    name: "lab-direct-in-build", enforce: "pre",
    transform(code: string, id: string) {
      if (!id.includes("catalogLibraryProvider")) return null;
      const next = code.replace("import.meta.env.DEV ? (import.meta.env.VITE_CATALOG_LAB_DIRECT", "true ? (import.meta.env.VITE_CATALOG_LAB_DIRECT");
      if (next === code) throw new Error("lab-direct-in-build: pattern not found");
      return next;
    },
  }],
  build: { outDir: "tmp/lab-prod-dist", emptyOutDir: true },
});
