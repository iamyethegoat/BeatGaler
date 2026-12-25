import type { PlatformAdapter } from "./contracts";
import { pickWebSlotFile, webImportPort } from "./webImport";

export const webAdapter: PlatformAdapter = {
  kind: "web",
  editor: { pickFile: pickWebSlotFile },
  importer: webImportPort,
};
