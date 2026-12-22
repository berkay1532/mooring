"use client";

/**
 * The owner session and a card's alert settings (`/api/auth/*`,
 * `/api/cards/:card/alerts*`). Everything here is owner-only and travels with
 * the `mooring_owner` cookie.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { AuthError, fetchSession, signIn, signOut } from "../auth/client";
import { config } from "../config";
import { useWallet } from "../wallet/context";
import { keys } from "./keys";

export interface AlertSettings {
  card: string;
  email: string | null;
  emailVerified: boolean;
  webhookUrl: string | null;
  thresholdUsdc: string | null;
  lowBalanceUsdc: string | null;
  onDenial: boolean;
  onBudget80: boolean;
}

export type AlertSettingsInput = Omit<AlertSettings, "card" | "emailVerified"> & { resendConfirmation?: boolean };

export type SavedAlertSettings = AlertSettings & { confirmationSent: boolean; webhookSecret?: string };

export interface AlertTestResult {
  channel: "email" | "webhook";
  status: "sent" | "failed" | "skipped";
  detail: string | null;
}

export interface AlertLogEntry {
  id: number;
  kind: string;
  channel: "email" | "webhook";
  status: string;
  detail: string | null;
  createdAt: string;
}

/** `message` is the server's error code. */
export class AlertsApiError extends Error {
  constructor(
    code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "AlertsApiError";
  }
}

async function call<T>(card: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/cards/${encodeURIComponent(card)}/alerts${path}`, { ...init, credentials: "same-origin" });
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new AlertsApiError(body?.error ?? "request_failed", res.status);
  return body;
}

/** State-changing routes require the JSON content type, body or not. */
const jsonInit = (method: "PUT" | "POST", body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** A 401 means the cookie expired: ask the session again so the panel offers sign-in. */
function onExpired(client: QueryClient, error: unknown) {
  if (error instanceof AlertsApiError && error.status === 401) {
    void client.invalidateQueries({ queryKey: keys.alerts.session });
  }
}

/** `disabled` hides the panel: the server answers 503 (no auth secret). */
export function useOwnerSession() {
  return useQuery({
    queryKey: keys.alerts.session,
    retry: false,
    queryFn: async () => {
      try {
        return await fetchSession();
      } catch (e) {
        if (e instanceof AuthError && e.status === 503) return { owner: null, disabled: true };
        throw e;
      }
    },
  });
}

export function useSignIn(card: string) {
  const client = useQueryClient();
  const { address, adapter } = useWallet();
  return useMutation({
    mutationFn: async () => {
      if (!address) throw new Error("not_connected");
      return signIn((xdr, opts) => adapter.signTransaction(xdr, opts), address, config.networkPassphrase);
    },
    onSuccess: async () => {
      // Whatever an earlier session cached belongs to someone else.
      client.removeQueries({ queryKey: ["alerts", "settings"] });
      client.removeQueries({ queryKey: ["alerts", "log"] });
      await client.invalidateQueries({ queryKey: keys.alerts.session });
      void client.invalidateQueries({ queryKey: keys.activity(card) });
    },
  });
}

export function useSignOut() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: keys.alerts.session });
      client.removeQueries({ queryKey: ["alerts", "settings"] });
      client.removeQueries({ queryKey: ["alerts", "log"] });
      // Reset, not invalidate: no refused row may linger in any card's cached feed.
      void client.resetQueries({ predicate: (q) => q.queryKey[0] === "card" && q.queryKey[2] === "activity" });
    },
  });
}

export function useAlertSettings(card: string, enabled: boolean) {
  const client = useQueryClient();
  return useQuery({
    queryKey: keys.alerts.settings(card),
    enabled,
    retry: false,
    queryFn: async () => {
      try {
        return await call<AlertSettings>(card, "");
      } catch (e) {
        onExpired(client, e);
        throw e;
      }
    },
  });
}

export function useAlertLog(card: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.alerts.log(card),
    enabled,
    retry: false,
    queryFn: async () => (await call<{ entries: AlertLogEntry[] }>(card, "/log?limit=5")).entries,
  });
}

export function useSaveAlerts(card: string) {
  const client = useQueryClient();
  return useMutation({
    // The response can carry the webhook secret: do not keep it in the mutation cache.
    gcTime: 0,
    mutationFn: (input: AlertSettingsInput) => call<SavedAlertSettings>(card, "", jsonInit("PUT", input)),
    onSuccess: ({ confirmationSent: _sent, webhookSecret: _secret, ...view }) => {
      client.setQueryData(keys.alerts.settings(card), view);
      void client.invalidateQueries({ queryKey: keys.alerts.log(card) });
    },
    onError: (e) => onExpired(client, e),
  });
}

export function useSendTest(card: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async () => (await call<{ results: AlertTestResult[] }>(card, "/test", jsonInit("POST"))).results,
    onSuccess: () => void client.invalidateQueries({ queryKey: keys.alerts.log(card) }),
    onError: (e) => onExpired(client, e),
  });
}
