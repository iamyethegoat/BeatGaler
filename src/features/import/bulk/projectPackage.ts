// One ZIP with everything a beat was made from: its project, the samples it uses and its stems.
import { createZipStore } from "../../../share/zipStore";
import type { PreparedTransferFiles } from "../../library/catalog/catalogMutations";
import type { ProjectGroup } from "../groupBeatFiles";
import type { ProjectDetails } from "./beatDetails";

export interface PackageSource { files: ReadonlyMap<string, File>; /** Every file of the folder, by its name in lower case. */ byName: ReadonlyMap<string, readonly string[]> }
export interface ProjectPackage { file: File; flags: NonNullable<PreparedTransferFiles["projectFlags"]>; /** Samples the project asks for that are not in the folder. */ missing: number; /** It did not fit with the stems. */ withoutStems: boolean }

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const inPackage = (path: string) => /\.(logicx|band)\//i.test(path);

/** null: larger than `maxBytes` even without the stems, or nothing to pack. */
export async function packProject({ name, project, details, stems, source, maxBytes }: {
  name: string; project: ProjectGroup | null; details: ProjectDetails | null; stems: readonly string[]; source: PackageSource; maxBytes: number | null;
}): Promise<ProjectPackage | null> {
  const parts = new Map<string, File>(); // path inside the ZIP → file
  const put = (at: string, path: string) => {
    const file = source.files.get(path);
    if (!file) return;
    let free = at;
    for (let n = 2; parts.has(free) && parts.get(free) !== file; n++) free = at.replace(/(\.[^./]*)?$/, ` ${n}$1`);
    parts.set(free, file);
  };
  let missing = 0;
  if (project) {
    const root = dirName(project.files[0]);
    const inside = (path: string) => (root === "" ? path : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : baseName(path));
    for (const path of project.files) put(inside(path), path);
    const content = new Set(project.content.filter((path) => !inPackage(path) || project.files.some((own) => path.startsWith(`${own}/`))));
    const used = new Set<string>();
    for (const sample of details?.samples ?? []) {
      const found = source.byName.get(sample.toLowerCase()) ?? [];
      const best = found.find((path) => content.has(path)) ?? found[0];
      if (best) used.add(best); else missing++;
    }
    // What several projects share travels whole only when we cannot tell what this one uses.
    for (const path of project.sharedContent && details?.samples ? used : new Set([...content, ...used])) put(inside(path), path);
  }
  const bare = new Map(parts);
  for (const path of stems) put(`Stems/${baseName(path)}`, path);

  const size = (all: ReadonlyMap<string, File>) => { let n = 1024; for (const [at, file] of all) n += file.size + 2 * at.length * 3 + 100; return n; };
  const fits = (all: ReadonlyMap<string, File>) => all.size > 0 && (maxBytes === null || size(all) <= maxBytes);
  const chosen = fits(parts) ? parts : fits(bare) ? bare : null;
  if (!chosen) return null;
  const zip = createZipStore();
  for (const [at, file] of chosen) await zip.add(at, file);
  const has = (extension: RegExp) => (project?.files ?? []).some((path) => extension.test(path));
  return {
    file: new File([zip.finish()], `${name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").replace(/[. ]+$/, "") || "Beat"}.zip`, { type: "application/zip" }),
    flags: { openable: project !== null, hasFlp: has(/\.flp$/i), hasAls: has(/\.als$/i), hasSamples: chosen.size > (project?.files.length ?? 0) },
    missing, withoutStems: chosen !== parts,
  };
}
