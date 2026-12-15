// Aviso de la galería: quien lo publica dice su tono; nadie lo deduce del texto.
export type NoticeTone = "success" | "error" | "progress" | "info";
export interface Notice { readonly tone: NoticeTone; readonly text: string }

const notice = (tone: NoticeTone) => (text: string): Notice => ({ tone, text });
export const successNotice = notice("success");
export const errorNotice = notice("error");
export const progressNotice = notice("progress");
export const infoNotice = notice("info");

export const sameNotice = (a: Notice | null, b: Notice | null): boolean => a === b || (a !== null && b !== null && a.tone === b.tone && a.text === b.text);
