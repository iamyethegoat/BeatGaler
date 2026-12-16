import type { PlatformAdapter } from "./contracts";
import { webAdapter } from "./webAdapter";

export const platform: PlatformAdapter = webAdapter;

export type { PlatformAdapter } from "./contracts";
