import { useCallback, useState } from "react";

/** Include/exclude tag filters for test harnesses (production state lives in the catalog query session). */
export function useTagFilterState() {
  const [includedTags, setIncluded] = useState<Set<string>>(new Set());
  const [excludedTags, setExcluded] = useState<Set<string>>(new Set());
  const clearTagFilters = useCallback(() => { setIncluded(new Set()); setExcluded(new Set()); }, []);
  const toggleTagFilter = useCallback((tag: string, mode: "include" | "exclude") => {
    const [toggled, other] = mode === "exclude" ? [setExcluded, setIncluded] : [setIncluded, setExcluded];
    toggled(current => { const next = new Set(current); next.has(tag) ? next.delete(tag) : next.add(tag); return next; });
    other(current => { const next = new Set(current); next.delete(tag); return next; });
  }, []);
  return { includedTags, excludedTags, clearTagFilters, toggleTagFilter };
}
