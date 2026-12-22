"use client";

import { useId, useState } from "react";

import { relativeTime } from "@/components/cards/ActivitySection";
import { KV_CLASS, SECTION_HEAD_CLASS, SECTION_LABEL_CLASS, SMALL_BUTTON_CLASS, SURFACE_CLASS } from "@/components/cards/PolicySection";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Pill } from "@/components/ui/Pill";
import {
  AlertsApiError,
  useAlertLog,
  useAlertSettings,
  useOwnerSession,
  useSaveAlerts,
  useSendTest,
  useSignIn,
  useSignOut,
  type AlertSettings,
  type AlertSettingsInput,
  type AlertTestResult,
} from "@/lib/query/alerts";
import { useWallet } from "@/lib/wallet/context";

const GENERIC = "Something went wrong. Try again.";

type ErrorField = "email" | "webhook" | "amount";

const FIELD_ERRORS: Record<string, { field: ErrorField; copy: string }> = {
  invalid_email: { field: "email", copy: "Enter a valid e-mail address." },
  invalid_webhook: { field: "webhook", copy: "Enter an https:// webhook URL without a user name or password." },
  private_webhook: { field: "webhook", copy: "Webhook host is private or unreachable" },
  invalid_amount: { field: "amount", copy: "Enter amounts as positive numbers with up to 7 decimals." },
};

const MAIL_FAILED = "Confirmation mail could not be sent — try Resend or contact the operator";

/** How many delivery log rows the panel shows. */
const LOG_ROWS = 5;

const code = (error: unknown): string => (error instanceof AlertsApiError ? error.message : "");

function loadError(error: unknown): string {
  switch (code(error)) {
    case "forbidden":
      return "Only the card's owner can manage its alerts.";
    case "no_database":
      return "Alerts are not available on this deployment.";
    default:
      return "Could not load the alert settings.";
  }
}

function testSummary(results: AlertTestResult[]): string {
  if (results.length === 0) return "Nothing to test: save a confirmed e-mail address or a webhook URL first.";
  return `Test: ${results.map((r) => `${r.channel === "email" ? "e-mail" : "webhook"} ${r.status}`).join(", ")}`;
}

/**
 * Alerts for one card: e-mail and webhook notifications, behind an owner
 * sign-in (a signed challenge, no transaction). Hidden when the deployment has
 * no auth secret.
 */
export function AlertsSection({ address }: { address: string }) {
  // Keyed, so an error of one card's panel does not follow the owner to the next card.
  return <AlertsPanel key={address} address={address} />;
}

function AlertsPanel({ address }: { address: string }) {
  const { address: wallet } = useWallet();
  const session = useOwnerSession();
  const signIn = useSignIn(address);
  const signOut = useSignOut();

  if (session.isLoading || session.data?.disabled) return null;
  const owner = session.data?.owner ?? null;
  const signedIn = owner !== null && owner === wallet;

  return (
    <section className={SURFACE_CLASS} aria-label="Alerts" data-testid="alerts-section">
      <div className={SECTION_HEAD_CLASS}>
        <span className={SECTION_LABEL_CLASS}>Alerts</span>
        {signedIn ? (
          <Button variant="ghost" className={SMALL_BUTTON_CLASS} onClick={() => signOut.mutate()} loading={signOut.isPending}>
            Sign out
          </Button>
        ) : null}
      </div>
      {signedIn ? (
        <p aria-live="polite" className="text-xs text-danger-text">
          {signOut.isError ? "Could not sign out. Try again." : ""}
        </p>
      ) : null}

      {session.isError ? (
        <p className="py-3 text-sm text-text-lo">
          Could not check your sign-in.{" "}
          <button type="button" className="underline" onClick={() => void session.refetch()}>
            Retry
          </button>
        </p>
      ) : signedIn ? (
        <SignedIn card={address} />
      ) : (
        <div className="py-3">
          <p className="mb-3 text-sm text-text-lo">
            {owner !== null
              ? "Signed in as another wallet — sign in again"
              : "Get an e-mail or a webhook call about payments, refusals and a low balance."}
          </p>
          <Button onClick={() => signIn.mutate()} loading={signIn.isPending}>
            Sign in to manage alerts
          </Button>
          <p aria-live="polite" className="mt-2 text-xs text-danger-text">
            {signIn.isError ? "Sign-in failed. Approve the request in your wallet and try again." : ""}
          </p>
        </div>
      )}
    </section>
  );
}

function SignedIn({ card }: { card: string }) {
  const settings = useAlertSettings(card, true);

  if (settings.data) return <AlertsForm card={card} saved={settings.data} />;
  if (settings.isError) {
    return (
      <p className="py-3 text-sm text-text-lo">
        {loadError(settings.error)}{" "}
        <button type="button" className="underline" onClick={() => void settings.refetch()}>
          Retry
        </button>
      </p>
    );
  }
  return <p className="py-3 text-sm text-text-lo">Loading alert settings…</p>;
}

interface Draft {
  email: string;
  webhookUrl: string;
  thresholdUsdc: string;
  lowBalanceUsdc: string;
  onDenial: boolean;
  onBudget80: boolean;
}

const toDraft = (s: AlertSettings): Draft => ({
  email: s.email ?? "",
  webhookUrl: s.webhookUrl ?? "",
  thresholdUsdc: s.thresholdUsdc ?? "",
  lowBalanceUsdc: s.lowBalanceUsdc ?? "",
  onDenial: s.onDenial,
  onBudget80: s.onBudget80,
});

const orNull = (value: string): string | null => value.trim() || null;

const toInput = (d: Draft): AlertSettingsInput => ({
  email: orNull(d.email),
  webhookUrl: orNull(d.webhookUrl),
  thresholdUsdc: orNull(d.thresholdUsdc),
  lowBalanceUsdc: orNull(d.lowBalanceUsdc),
  onDenial: d.onDenial,
  onBudget80: d.onBudget80,
});

function AlertsForm({ card, saved }: { card: string; saved: AlertSettings }) {
  const id = useId();
  const [draft, setDraft] = useState(() => toDraft(saved));
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState("");
  const save = useSaveAlerts(card);
  const test = useSendTest(card);
  const log = useAlertLog(card, true);

  const fieldError = save.isError ? FIELD_ERRORS[code(save.error)] : undefined;
  const errorFor = (field: ErrorField) => (fieldError?.field === field ? fieldError.copy : undefined);
  const amountErrorId = `${id}-threshold-error`;
  const pending = saved.email !== null && !saved.emailVerified;

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  /** `resend` sends the saved values, so half-typed edits are neither saved nor lost. */
  function submit(resend: boolean) {
    const input = resend ? { ...toInput(toDraft(saved)), resendConfirmation: true } : toInput(draft);
    const mailDue = resend || (input.email !== null && input.email !== saved.email);
    setStatus("");
    test.reset();
    save.mutate(input, {
      onSuccess: (result) => {
        if (!resend) setDraft(toDraft(result));
        if (result.webhookSecret) {
          setSecret(result.webhookSecret);
          setCopied(false);
        }
        if (result.confirmationSent) setStatus("Confirmation mail sent. Check your inbox.");
        else if (mailDue && result.email && !result.emailVerified) setStatus(MAIL_FAILED);
        else setStatus("Saved");
      },
      onError: (error) => {
        // A field's own error text is not announced, so the status line repeats it.
        const fallback = code(error) === "rate_limited" ? "Too many requests — try again in a minute." : GENERIC;
        setStatus(FIELD_ERRORS[code(error)]?.copy ?? fallback);
      },
    });
  }

  function sendTest() {
    setStatus("");
    test.mutate(undefined, {
      onSuccess: (results) => setStatus(testSummary(results)),
      onError: (error) => setStatus(code(error) === "rate_limited" ? "Daily test limit reached" : GENERIC),
    });
  }

  async function copySecret() {
    try {
      await navigator.clipboard.writeText(secret as string);
      setCopied(true);
    } catch {
      // The secret stays on screen and selectable.
    }
  }

  const entries = (log.data ?? []).slice(0, LOG_ROWS);

  return (
    <div>
      <Field
        label="E-mail"
        type="email"
        autoComplete="email"
        value={draft.email}
        onChange={(e) => set("email", e.target.value)}
        error={errorFor("email")}
      />
      {pending ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Pill tone="frozen">Pending confirmation</Pill>
          <Button variant="ghost" className={SMALL_BUTTON_CLASS} onClick={() => submit(true)} disabled={save.isPending}>
            Resend
          </Button>
        </div>
      ) : null}
      <Field
        label="Webhook URL"
        type="url"
        placeholder="https://"
        value={draft.webhookUrl}
        onChange={(e) => set("webhookUrl", e.target.value)}
        error={errorFor("webhook")}
      />
      {secret ? (
        <div className="mt-2 rounded-[10px] border border-amber/30 bg-bg-raised px-3.5 py-2.5">
          <p className="text-xs text-text-hi">Webhook signing secret</p>
          <p className="text-xs text-text-lo">Shown once. Store it now.</p>
          <div className="mt-1.5 flex items-center justify-between gap-3">
            <code className="min-w-0 break-all font-mono text-xs text-text-hi">{secret}</code>
            <Button variant="ghost" className={SMALL_BUTTON_CLASS} onClick={() => void copySecret()}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      ) : null}
      <Field
        id={`${id}-threshold`}
        label="Payment above (USDC)"
        inputMode="decimal"
        value={draft.thresholdUsdc}
        onChange={(e) => set("thresholdUsdc", e.target.value)}
        error={errorFor("amount")}
      />
      <Field
        label="Balance below (USDC)"
        inputMode="decimal"
        value={draft.lowBalanceUsdc}
        onChange={(e) => set("lowBalanceUsdc", e.target.value)}
        invalid={Boolean(errorFor("amount"))}
        {...(errorFor("amount") ? { "aria-describedby": amountErrorId } : {})}
      />

      <div className="mt-3.5 flex flex-col gap-2 text-sm text-text-hi">
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-amber" checked={draft.onDenial} onChange={(e) => set("onDenial", e.target.checked)} />
          Refused payments
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-amber" checked={draft.onBudget80} onChange={(e) => set("onBudget80", e.target.checked)} />
          80 % of period budget
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2.5">
        <Button onClick={() => submit(false)} loading={save.isPending}>
          Save
        </Button>
        <Button variant="ghost" onClick={sendTest} loading={test.isPending}>
          Send test
        </Button>
      </div>
      <p aria-live="polite" className="mt-2 text-xs text-text-lo">
        {status}
      </p>

      {entries.length > 0 ? (
        <ol className="mt-1" aria-label="Recent deliveries">
          {entries.map((entry) => (
            <li key={entry.id} className={`${KV_CLASS} text-xs text-text-lo`}>
              {entry.status} · {entry.channel === "email" ? "e-mail" : "webhook"} · {relativeTime(entry.createdAt)}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
