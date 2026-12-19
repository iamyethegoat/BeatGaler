// Ola 6 · conflict B: a save refused because someone else saved the beat first (409 VERSION_CONFLICT). The save marks its error; Edit
// sees the mark and opens the conflict window (components/EditConflict.tsx) instead of an error line.
export const markEditConflict = <E extends object>(error: E): E & { editConflict: true } => Object.assign(error, { editConflict: true as const });
export const isEditConflict = (error: unknown): boolean => typeof error === "object" && error !== null && (error as { editConflict?: unknown }).editConflict === true;
