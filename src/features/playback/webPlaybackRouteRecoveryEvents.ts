export const WEB_PLAYBACK_ROUTE_RECOVERY_EVENT = "beatgaler:web-playback-route-recovery";

export type WebPlaybackRouteRecoveryPhase = "begin" | "ready" | "failed";

export interface WebPlaybackRouteRecoveryDetail {
  beatId: string;
  phase: WebPlaybackRouteRecoveryPhase;
  url?: string;
}
