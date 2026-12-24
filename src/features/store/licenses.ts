// The five licenses of the store, for who sells and who buys: their names, the files each one brings and how money is written. The server's
// table rules (cloud-server/store/licenses.js); what a license allows and its contract always come from the server, never from here.
export type LicenseTier = "BASIC" | "PREMIUM" | "TRACKOUT" | "UNLIMITED" | "EXCLUSIVE";
export type FileClass = "MP3" | "WAV" | "STEMS" | "PROJECT";

/** `files`: what the license always brings. Exclusive also brings the project when the producer includes it with that beat. */
export const LICENSES: readonly { tier: LicenseTier; name: string; files: readonly FileClass[]; suggestedMinor: number }[] = [
  { tier: "BASIC", name: "Basic", files: ["MP3"], suggestedMinor: 2900 },
  { tier: "PREMIUM", name: "Premium", files: ["MP3", "WAV"], suggestedMinor: 4900 },
  { tier: "TRACKOUT", name: "Trackout", files: ["MP3", "WAV", "STEMS"], suggestedMinor: 9900 },
  { tier: "UNLIMITED", name: "Unlimited", files: ["MP3", "WAV", "STEMS"], suggestedMinor: 19900 },
  { tier: "EXCLUSIVE", name: "Exclusive", files: ["MP3", "WAV", "STEMS"], suggestedMinor: 49900 },
];
export const licenseName = (tier: string) => LICENSES.find((license) => license.tier === tier)?.name ?? tier;
/** «Premium license». */
export const licenseTitle = (tier: string) => `${licenseName(tier)} license`;

/** A file on its own: a chip, a row. */
export const FILE_NAME: Readonly<Record<FileClass, string>> = { MP3: "MP3", WAV: "WAV", STEMS: "Stems", PROJECT: "Project" };
/** The same inside a sentence: «MP3, WAV, stems». */
export const fileWord = (file: FileClass) => (file === "STEMS" || file === "PROJECT" ? FILE_NAME[file].toLowerCase() : file);
export const filesText = (files: readonly FileClass[]) => files.map(fileWord).join(", ");

/** «$29», «$29.50», «$1,200»: always US dollars. */
export const money = (minor: number) => `$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
