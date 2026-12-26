// Lo único de PostHog que usa BeatGaler: la edición corta y la pieza que da forma a los errores. Los dos se importan aquí por su nombre para que el
// build deje fuera las demás piezas; `analytics.ts` carga este archivo entero en el primer envío.
export { default as posthog } from "posthog-js/dist/module.slim";
export { ErrorTrackingExtensions } from "posthog-js/dist/extension-bundles";
