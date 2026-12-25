// Medición del embudo y registro de errores (plan de lanzamiento comercial, D9 y T15). Única puerta hacia PostHog: el resto de la aplicación
// solo llama a `track`, `identifyAccount`, `forgetAccount` y `reportError`.
// Reglas: solo eventos explícitos; nada se guarda en el dispositivo (`persistence: 'memory'`); nunca viajan nombres de beats, archivos, correos,
// nombres de usuario ni tokens. Fuera de producción no se carga la biblioteca ni se envía nada.
import type { PostHogConfig } from "posthog-js/dist/module.slim";

// Clave pública del proyecto (va en el paquete del navegador por diseño). Región del proyecto: Unión Europea (D9).
const PROJECT_KEY = "phc_oHHnSp8N5itWhuKhjEMK73dfR9b2Carw4ydFVWLghw8N";
const API_HOST = "https://eu.i.posthog.com";
const PRODUCTION_HOSTS = ["beatgaler.com", "www.beatgaler.com"];

const CONFIG: Partial<PostHogConfig> = {
  api_host: API_HOST,
  persistence: "memory",
  person_profiles: "identified_only",
  autocapture: false,
  capture_pageview: false,
  capture_pageleave: false,
  capture_dead_clicks: false,
  rageclick: false,
  capture_heatmaps: false,
  capture_performance: false,
  capture_exceptions: false,
  disable_session_recording: true,
  disable_surveys: true,
  disable_web_experiments: true,
  disable_external_dependency_loading: true,
  advanced_disable_flags: true,
};

export type AnalyticsEvent =
  | "landing_viewed" | "create_gallery_clicked" | "login_clicked"
  // El registro, paso a paso: se vio el formulario, se envió, llegó a la pantalla del código, terminó o falló (`step` y `reason`).
  | "signup_viewed" | "signup_started" | "signup_code_shown" | "signup_failed" | "signup_completed" | "login_completed"
  // Volver: la galería de la cuenta abierta, una vez por carga, con cuántos beats tiene (`beats`, por tramos).
  | "gallery_opened"
  // Usarla. `place`: «guest» o «gallery». `beat_added` dice de dónde vino (`source`: single, folder, guest) y con cuántos queda (`beats`).
  | "add_opened" | "review_opened" | "beat_added" | "beat_played" | "beat_shared"
  | "folder_read" | "folder_finished"
  // Desde el teléfono se pidió por correo la dirección de la app, para seguir en la computadora.
  | "app_link_sent"
  | "beat_limit_reached" | "plans_viewed" | "checkout_started" | "checkout_ended"
  // Entrada sin registro (O2-7). Solo cuentan pasos: nunca llevan nombres ni datos de un beat.
  | "guest_gallery_opened" | "guest_beat_added" | "guest_second_beat_attempted" | "guest_migration_completed" | "guest_migration_failed";
export type AnalyticsProps = Record<string, string | number | boolean>;

/** Cuántos beats, por tramos: el 1 y el 2 se distinguen; de ahí en adelante basta el tamaño de la biblioteca. */
export function beatsRange(count: number): string {
  if (count <= 2) return String(Math.max(0, count));
  return count <= 5 ? "3-5" : count <= 20 ? "6-20" : count <= 100 ? "21-100" : "100+";
}

/** El código de un fallo conocido («SIGNUP_CODE_INVALID»), nunca su texto: un mensaje puede traer lo que la persona escribió. */
export function failureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code) ? code : "UNKNOWN";
}

export interface AnalyticsClient {
  capture(event: string, props?: AnalyticsProps): unknown;
  identify(accountId: string): unknown;
  reset(): unknown;
  captureException(error: unknown): unknown;
}

/** `load: null` = medición apagada. El cliente se carga en el primer uso y las llamadas se entregan en orden. Un fallo de carga o de envío nunca llega a la aplicación. */
export function createAnalytics(load: (() => Promise<AnalyticsClient>) | null) {
  let client: Promise<AnalyticsClient | null> | null = null;
  const use = (send: (client: AnalyticsClient) => unknown) => {
    if (!load) return;
    client ??= load().catch(() => null);
    void client.then((ready) => { if (ready) send(ready); }).catch(() => {});
  };
  return {
    track: (event: AnalyticsEvent, props?: AnalyticsProps) => use((c) => c.capture(event, props)),
    identifyAccount: (accountId: string) => use((c) => c.identify(accountId)),
    forgetAccount: () => use((c) => c.reset()),
    reportError: (error: unknown) => use((c) => c.captureException(error)),
  };
}

/** Procedencia de la visita: parámetros UTM y solo el dominio de la página de origen (nunca su ruta ni su consulta). */
export function campaignProps(search: string, referrer: string): AnalyticsProps {
  const props: AnalyticsProps = {};
  const params = new URLSearchParams(search);
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const value = params.get(key)?.trim().slice(0, 120);
    if (value) props[key] = value;
  }
  try { if (referrer) props.referrer_host = new URL(referrer).hostname; } catch { /* Procedencia no interpretable: se omite. */ }
  return props;
}

const inProduction = !import.meta.env.DEV && typeof window !== "undefined" && PRODUCTION_HOSTS.includes(window.location.hostname);

export const { track, identifyAccount, forgetAccount, reportError } = createAnalytics(inProduction ? async () => {
  // La edición corta de la biblioteca (la mitad de peso), más la pieza que da forma a los errores: lo demás está apagado en CONFIG.
  const [{ default: posthog }, { ErrorTrackingExtensions }] = await Promise.all([import("posthog-js/dist/module.slim"), import("posthog-js/dist/extension-bundles")]);
  posthog.init(PROJECT_KEY, { ...CONFIG, __extensionClasses: ErrorTrackingExtensions });
  return posthog;
} : null);
