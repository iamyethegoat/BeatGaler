// Aviso de la galería: quien lo publica dice su tono; nadie lo deduce del texto.
export type NoticeTone = "success" | "error" | "progress" | "info";
/** Un aviso puede ofrecer UNA acción (p. ej. «Discard»); mientras la tiene, no desaparece solo tan pronto. */
export interface NoticeAction { readonly label: string; readonly run: () => void }
export interface Notice { readonly tone: NoticeTone; readonly text: string; readonly action?: NoticeAction }

const notice = (tone: NoticeTone) => (text: string): Notice => ({ tone, text });
export const successNotice = notice("success");
export const errorNotice = notice("error");
export const progressNotice = notice("progress");
export const infoNotice = notice("info");

export const sameNotice = (a: Notice | null, b: Notice | null): boolean => a === b || (a !== null && b !== null && a.tone === b.tone && a.text === b.text && a.action?.label === b.action?.label);
