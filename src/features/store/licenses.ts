// The five licenses of the store, for who sells and who buys: their names, the files each one brings and how money is written. The server's
// table rules (cloud-server/store/licenses.js); what a license allows and its contract always come from the server, never from here.
export type LicenseTier = "BASIC" | "PREMIUM" | "TRACKOUT" | "UNLIMITED" | "EXCLUSIVE";
export type FileClass = "MP3" | "WAV" | "STEMS" | "PROJECT";

/** Samples of other people's music that are not cleared yet, as the producer declared them: none, or some and maybe which ones. */
export type Samples = { which: string | null } | null;

/** `needs`: what a beat must have to be sold with the license. `extras`: what the license also brings if the beat has it. Exclusive also
    brings the project when the producer includes it with that beat. */
export const LICENSES: readonly { tier: LicenseTier; name: string; needs: readonly FileClass[]; extras: readonly FileClass[]; suggestedMinor: number }[] = [
  { tier: "BASIC", name: "Basic", needs: ["MP3"], extras: [], suggestedMinor: 2900 },
  { tier: "PREMIUM", name: "Premium", needs: ["MP3", "WAV"], extras: [], suggestedMinor: 4900 },
  { tier: "TRACKOUT", name: "Trackout", needs: ["MP3", "WAV", "STEMS"], extras: [], suggestedMinor: 9900 },
  { tier: "UNLIMITED", name: "Unlimited", needs: ["MP3", "WAV"], extras: ["STEMS"], suggestedMinor: 19900 },
  { tier: "EXCLUSIVE", name: "Exclusive", needs: ["MP3", "WAV"], extras: ["STEMS"], suggestedMinor: 49900 },
];
/** What a beat with these files still needs to be sold with the license. */
export const missingFiles = ({ needs }: { needs: readonly FileClass[] }, has: readonly FileClass[]) => needs.filter((file) => !has.includes(file));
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
