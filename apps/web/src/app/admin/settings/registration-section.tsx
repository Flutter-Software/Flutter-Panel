"use client";

/**
 * Settings → Authentication → Registration.
 *
 * Two stand-alone switches, so like Telemetry they save the moment they flip
 * instead of going through the unsaved-changes bar. Each switch is optimistic
 * and rolls back if the save fails.
 *
 * - "Allow registration" closes the public /register page and stops SSO from
 *   creating accounts for people the panel doesn't know yet. Admin-created
 *   users and server invites keep working.
 * - "Require email verification" holds each sign-up until the person enters
 *   the 6-digit code emailed to them; only then is the account created. It
 *   needs SMTP, so the card warns when mail isn't set up.
 */

import { useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Switch } from "@mantine/core";
import { SettingsCard, SettingsToggleRow } from "./workspace";

export type RegistrationPublic = {
  enabled: boolean;
  requireEmailVerification: boolean;
  /** True when a mail server (saved or from the environment) can send codes. */
  smtpConfigured: boolean;
};

export type RegistrationDraft = Pick<RegistrationPublic, "enabled" | "requireEmailVerification">;

export function RegistrationSection({
  registration,
  pending,
  onSave,
  onOpenMail,
}: {
  registration: RegistrationPublic | undefined;
  pending: boolean;
  /** Persists the full pair; resolves false when the save failed. */
  onSave: (next: RegistrationDraft) => Promise<boolean>;
  /** Jumps to Settings → Email, used by the "SMTP isn't set up" warning. */
  onOpenMail: () => void;
}) {
  const [enabled, setEnabled] = useState(true);
  const [verify, setVerify] = useState(true);

  useEffect(() => {
    if (!registration) return;
    setEnabled(registration.enabled);
    setVerify(registration.requireEmailVerification);
  }, [registration]);

  /** Optimistically apply one switch, save both, and undo on failure. */
  async function save(next: RegistrationDraft) {
    const previous = { enabled, requireEmailVerification: verify };
    setEnabled(next.enabled);
    setVerify(next.requireEmailVerification);
    const ok = await onSave(next);
    if (!ok) {
      setEnabled(previous.enabled);
      setVerify(previous.requireEmailVerification);
    }
  }

  // Verification with no mail server means every sign-up fails at "send code".
  const mailMissing = Boolean(registration && enabled && verify && !registration.smtpConfigured);

  return (
    <SettingsCard title="Registration" footer={<span>Changes save automatically.</span>}>
      <SettingsToggleRow
        title="Allow registration"
        description="Let people create their own account from the sign-in page. When off, only admins can add users. Server invites still work, and SSO only signs in people who already have an account."
        control={
          <Switch
            checked={enabled}
            disabled={!registration || pending}
            onChange={(event) => void save({ enabled: event.currentTarget.checked, requireEmailVerification: verify })}
            aria-label="Allow registration"
          />
        }
      />
      <SettingsToggleRow
        title="Require email verification"
        description={
          enabled
            ? "Accounts are only created once the person enters the 6-digit code sent to their email. Unconfirmed sign-ups are discarded after 24 hours. When off, accounts are ready straight away and anyone waiting on a code can sign in."
            : "Applies when registration is allowed. Accounts created by admins never need it."
        }
        control={
          <Switch
            checked={verify}
            disabled={!registration || pending}
            onChange={(event) => void save({ enabled, requireEmailVerification: event.currentTarget.checked })}
            aria-label="Require email verification"
          />
        }
      />
      {mailMissing ? (
        <div className="flex items-start gap-2 border-l-2 border-status-warn bg-status-warn/10 px-5 py-3 text-sm text-status-warn sm:px-6">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <span>
            {"Email isn't set up, so nobody can register until it is. "}
            <button type="button" className="font-medium underline underline-offset-2" onClick={onOpenMail}>
              Set up email
            </button>{" "}
            or turn verification off.
          </span>
        </div>
      ) : null}
      {enabled && !verify ? (
        <div className="flex items-start gap-2 px-5 py-3 text-sm text-muted-foreground sm:px-6">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <span>
            Without verification, nobody proves they own the address they sign up with. A pending server invite
            sent to an address goes to whoever registers that address first.
          </span>
        </div>
      ) : null}
    </SettingsCard>
  );
}
