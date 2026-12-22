"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef } from "react";

export interface AlertsDeepLinkProps {
  /** Called once when the current URL carries `?card=<address>`. */
  onCard: (card: string) => void;
  /** Called once when the current URL carries `?alerts=confirmed`. */
  onConfirmed: () => void;
}

/**
 * `/cards?card=<address>` — the link in alert e-mails and webhooks — and
 * `/cards?alerts=confirmed`, where the e-mail confirmation redirects. Renders
 * nothing; its own component for the same reason as `FundDeepLink`
 * (`useSearchParams` needs a `<Suspense>` boundary).
 */
export function AlertsDeepLink({ onCard, onConfirmed }: AlertsDeepLinkProps) {
  const params = useSearchParams();
  const router = useRouter();

  const callbacks = useRef({ onCard, onConfirmed });
  callbacks.current = { onCard, onConfirmed };
  const fired = useRef(false);

  useEffect(() => {
    if (fired.current) return;
    const card = params?.get("card");
    const confirmed = params?.get("alerts") === "confirmed";
    if (!card && !confirmed) return;
    fired.current = true;
    if (card) callbacks.current.onCard(card);
    if (confirmed) callbacks.current.onConfirmed();
    router.replace("/cards");
  }, [params, router]);

  return null;
}
