export function startupCacheContext(libraryCache: "hit" | "miss" | "invalid" | "unavailable_or_invalid") {
  let navigationType = "unknown";
  try {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    navigationType = navigation?.type ?? "unknown";
  } catch { /* Missing timing APIs must not turn a usable library cache into a miss. */ }
  return {
    navigation_type: navigationType,
    startup_type: navigationType === "reload" ? "reload"
      : libraryCache === "hit" ? "warm" : libraryCache === "miss" ? "cold" : "unknown",
  };
}
