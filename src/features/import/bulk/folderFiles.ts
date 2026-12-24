// The files of a folder, chosen or dropped, with their path inside it. Nothing is read here: only names, sizes and dates.
export interface FolderFile { path: string; file: File }

/** Phones cannot choose a folder. */
export const canChooseFolder = () => "webkitdirectory" in HTMLInputElement.prototype && !window.matchMedia?.("(pointer: coarse)").matches;

/** Opens the browser's folder picker; null when it is closed without choosing. */
export function pickFolder(): Promise<FolderFile[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.addEventListener("change", () => resolve(Array.from(input.files ?? [], (file) => ({ path: file.webkitRelativePath.split("/").slice(1).join("/") || file.name, file }))), { once: true });
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.click();
  });
}

/** Files chosen one by one: two may have the same name, so each has its own path. */
export const pickedFiles = (files: readonly File[]): FolderFile[] => files.map((file, i) => ({ path: `${i}/${file.name}`, file }));

/** What was dropped, if it is a folder or several files. Call it inside the drop event: the browser only lends its contents then. */
export function droppedFolder(transfer: Pick<DataTransfer, "items" | "files">): Promise<FolderFile[]> | null {
  const entries = Array.from(transfer.items ?? [], (item) => item.webkitGetAsEntry?.() ?? null).filter((entry) => entry !== null);
  if (entries.some((entry) => entry.isDirectory)) {
    // One folder is the library itself; next to other things, its name says where each file came from.
    return entries.length === 1 ? readEntry(entries[0], "") : Promise.all(entries.map((entry) => readEntry(entry, entry.name))).then((all) => all.flat());
  }
  const files = Array.from(transfer.files ?? []);
  return files.length > 1 ? Promise.resolve(files.map((file) => ({ path: file.name, file }))) : null;
}

/** A file or folder that cannot be read is skipped: the rest of the library still counts. */
async function readEntry(entry: FileSystemEntry, path: string): Promise<FolderFile[]> {
  if (entry.isFile) {
    const file = await new Promise<File | null>((resolve) => (entry as FileSystemFileEntry).file(resolve, () => resolve(null)));
    return file ? [{ path, file }] : [];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const found: FolderFile[] = [];
  // The browser hands a folder over in blocks; an empty one is the end.
  for (;;) {
    const block = await new Promise<FileSystemEntry[]>((resolve) => reader.readEntries(resolve, () => resolve([])));
    if (!block.length) return found;
    for (const files of await Promise.all(block.map((child) => readEntry(child, path ? `${path}/${child.name}` : child.name)))) for (const file of files) found.push(file);
  }
}
