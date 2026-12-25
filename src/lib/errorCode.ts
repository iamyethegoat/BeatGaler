/** The code of a refusal (CatalogApiError, ShareApiError, the transport's errors…); null when it has none, as a network failure. */
export const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : null;
};

/** What a thrown value says. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
