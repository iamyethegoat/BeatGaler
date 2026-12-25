import type { PlatformAdapter } from "./contracts";
import { getWebClientId } from "../lib/webClientId";
import { pickWebSlotFile, webImportPort } from "./webImport";

export const webAdapter: PlatformAdapter = {
  kind: "web",
  external: { async openUrl(url) { window.open(url, "_blank", "noopener,noreferrer"); } },
  account: { async getInstallationId() { return getWebClientId(); } },
  editor: { pickFile: pickWebSlotFile },
  importer: webImportPort,
};
