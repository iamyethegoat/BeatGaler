// What an account, its plan and its sessions look like in the answers of Galer Cloud. Types only: importing them loads nothing.

export type OAuthProvider = "google" | "x";
export type BeatGalerPlanId = "free" | "paid_entry" | "highest_paid";
export type BeatGalerBillingInterval = "month" | "year";
export interface BeatGalerPlanPrice {
  amount_minor: number; currency: string; interval: BeatGalerBillingInterval | null; offer_id: string | null;
  /** A discounted price: the full price in Polar, and whether the discount is only for the first year. */
  list_amount_minor?: number; discount_first_year?: boolean;
  /** What a beta tester pays inside the beta discount window, and (once that price is the one shown) when the window closes. */
  beta_amount_minor?: number; discount_until?: number;
}
export interface BeatGalerPlanDefinition {
  id: BeatGalerPlanId;
  label: string;
  checkout_available?: boolean;
  /** The monthly price (or a free plan's $0). */
  price?: BeatGalerPlanPrice;
  /** Every interval the plan can be bought with, monthly first; a yearly price only where Galer Cloud sells it. */
  prices?: BeatGalerPlanPrice[];
  entitlements: { upload_project: boolean; early_access: boolean };
  quotas: {
    max_beats: number | null;
    max_project_zip_bytes: number | null;
    max_quick_packs?: number | null;
    youtube_uploads_per_month?: number | null;
    max_active_devices?: number | null;
    max_simultaneous_sessions?: number | null;
  };
}
export interface BeatGalerAccount {
  id: string;
  username: string;
  username_source?: "beatgaler" | "x";
  official_username?: boolean;
  email?: string | null;
  email_verified?: boolean;
  /** The Cloud can send email. */
  email_delivery_configured?: boolean;
  storage_ready: boolean;
  has_password?: boolean;
  mfa_enabled?: boolean;
  plan?: {
    base_plan_id: BeatGalerPlanId;
    effective_plan_id: BeatGalerPlanId;
    initial_checkout_allowed?: boolean;
    label: string;
    effective_until?: number | null;
    access_source?: string;
    entitlements: { upload_project: boolean; bulk_youtube_upload: "none" | "limited" | "full"; early_access: boolean };
    quotas: {
      max_beats: number | null;
      max_project_zip_bytes: number | null;
      youtube_uploads_per_day: number | null;
      youtube_uploads_per_month: number | null;
      max_active_devices?: number | null;
      max_simultaneous_sessions?: number | null;
    };
    referral?: { rewarded_referrals_per_month: number; reward_plan_id: string; reward_days: number };
    /** Only for a beta tester (now or once): the beta's dates. The discount window is [discount_from, discount_until). */
    beta?: { ends_at: number; notice_from: number; discount_from: number; discount_until: number };
    /** Only for BeatGaler's owner: Settings shows the row that creates beta links. */
    beta_links?: boolean;
    access?: {
      commercialPlanId: BeatGalerPlanId;
      commercialAccessPlanId?: BeatGalerPlanId | null;
      commercialAccessState: string;
      effectivePlanId: BeatGalerPlanId;
      capabilities: BeatGalerPlanDefinition["entitlements"];
      quotas: BeatGalerPlanDefinition["quotas"];
      accessSources: Array<{ type: string; mode: string; planId: BeatGalerPlanId; validUntil: number | null }>;
      nextRecalculationAt: number | null;
      billing: {
        paidThrough: number | null; graceUntil: number | null; cancelAtPeriodEnd: boolean;
        nextPlanId: BeatGalerPlanId | null; nextPlanEffectiveAt: number | null;
        providerStatus?: string | null; endedAt?: number | null;
        /** How the subscription is billed now, and how it will be from `nextPlanEffectiveAt`. */
        interval?: BeatGalerBillingInterval | null; nextInterval?: BeatGalerBillingInterval | null;
      };
    };
  };
  providers?: {
    google?: { connected: boolean; email?: string | null; name?: string | null };
    x?: { connected: boolean; username?: string | null; name?: string | null };
  };
}

export interface BeatGalerSessionInfo {
  id: string;
  current: boolean;
  created_at: string;
  expires_at: string;
  last_seen_at?: string | null;
  client_name?: string | null;
}

/** What Galer Cloud answers when it opens or confirms a session. */
export type AuthResponse = {
  ok: boolean;
  csrf_token?: string;
  session_transport?: "cookie";
  session_rotated?: boolean;
  user: BeatGalerAccount;
  linked?: boolean;
  pending?: boolean;
};

/** A sign-up that still waits for its emailed code, or for the account to be set up. */
export type PendingBeatGalerSignup = {
  signup_pending: boolean;
  signup_id?: string;
  recovered?: boolean;
  continuation_secret?: string;
  status: string;
  expires_at?: string;
};

/** A personal beta link of the owner. */
export interface BeatGalerBetaLink { code: string; created_at: number; used: boolean; used_by: string | null }
