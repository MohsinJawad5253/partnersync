"use client";
// Reset a password with an Admin-created link (P1-12). The link is `/reset#<token>`. The token is read from the fragment,
// removed from the address bar at once, kept in memory only and sent once, in the body of POST /v1/reset-links/use,
// together with the new password. Every unusable link gets the same generic sentence, as the API does (nothing tells an
// outsider why). The token and the passwords are forgotten after the attempt.
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Field, Notice, PageHeading, SubmitButton } from "../../../components/ui";
import { api, isAbort, isApiError } from "../../../lib/api";
import { takeFragmentToken } from "../../../lib/fragment-token";
import { genericErrorMessage, retryText } from "../../../lib/messages";
import { useAbortScope } from "../../../lib/use-abort-scope";
import {
  fieldMessage,
  PASSWORD_RULE_TEXT,
  validateNewPassword,
  validatePasswordConfirmation,
  type FieldError,
} from "../../../lib/validation";

type Phase = "reading" | "no-link" | "form" | "done" | "dead";

export default function ResetPage() {
  const scope = useAbortScope();
  const read = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>("reading");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [errors, setErrors] = useState<{ password?: FieldError; confirmation?: FieldError }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Read the fragment once. React runs effects twice in development; the second run must not find an empty address bar
  // and conclude the link is missing, so the first result is kept.
  useEffect(() => {
    if (!read.current) {
      read.current = true;
      tokenRef.current = takeFragmentToken(window);
    }
    setPhase(tokenRef.current === null ? "no-link" : "form");
    // No cleanup: the token lives in this component's ref only, so leaving the page forgets it with the component.
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = tokenRef.current;
    if (busy || token === null) return;
    const next: { password?: FieldError; confirmation?: FieldError } = {};
    const passwordError = validateNewPassword(password);
    const confirmationError = validatePasswordConfirmation(password, confirmation);
    if (passwordError !== null) next.password = passwordError;
    if (confirmationError !== null) next.confirmation = confirmationError;
    setErrors(next);
    setFailure(null);
    if (next.password !== undefined) return void passwordRef.current?.focus();
    if (next.confirmation !== undefined) return void confirmRef.current?.focus();

    setBusy(true);
    try {
      await api.useResetLink(token, password, { signal: scope() });
      tokenRef.current = null;
      setPassword("");
      setConfirmation("");
      setPhase("done");
    } catch (error) {
      if (isAbort(error)) return;
      if (isApiError(error, "reset_link_invalid")) {
        // The link is spent or not valid: it cannot work again, so forget it.
        tokenRef.current = null;
        setPassword("");
        setConfirmation("");
        setPhase("dead");
      } else if (isApiError(error, "validation_failed")) {
        // Checked after the link: the link is untouched, so the person may try another password.
        setErrors({ password: "too_short" });
        setFailure(`That password was not accepted. ${PASSWORD_RULE_TEXT}`);
      } else if (isApiError(error) && error.status === 429) {
        setFailure(retryText(error.retryAfter));
      } else {
        setFailure(genericErrorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="reset-heading" className="card">
      <PageHeading id="reset-heading">Reset your password</PageHeading>

      {phase === "reading" ? <p role="status">Checking your link…</p> : null}

      {phase === "no-link" ? (
        <>
          <Notice
            kind="error"
            message="This page needs a reset link. Open the link an Admin gave you."
          />
          <p>
            <Link href="/sign-in">Go to sign in</Link>
          </p>
        </>
      ) : null}

      {phase === "dead" ? (
        <>
          <Notice
            kind="error"
            message="This reset link is not valid. It may have expired or already been used."
          />
          <p>Ask an Admin of your organisation for a new link. A link works only once.</p>
          <p>
            <Link href="/sign-in">Go to sign in</Link>
          </p>
        </>
      ) : null}

      {phase === "done" ? (
        <>
          <Notice
            kind="success"
            message="Your password was changed. Every device you were signed in on has been signed out."
            focusOnAppear
          />
          <p>
            <Link className="button primary" href="/sign-in">
              Sign in with your new password
            </Link>
          </p>
        </>
      ) : null}

      {phase === "form" ? (
        <>
          <Notice kind="error" message={failure} />
          <form onSubmit={(event) => void onSubmit(event)} noValidate className="form">
            <Field
              label="New password"
              type="password"
              name="new-password"
              autoComplete="new-password"
              hint={PASSWORD_RULE_TEXT}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              inputRef={passwordRef}
              error={errors.password !== undefined ? fieldMessage(errors.password) : null}
            />
            <Field
              label="Repeat the new password"
              type="password"
              name="confirm-password"
              autoComplete="new-password"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              inputRef={confirmRef}
              error={errors.confirmation !== undefined ? fieldMessage(errors.confirmation) : null}
            />
            <SubmitButton busy={busy} busyText="Changing password…">
              Change password
            </SubmitButton>
          </form>
        </>
      ) : null}
    </section>
  );
}
