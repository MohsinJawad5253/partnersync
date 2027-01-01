"use client";
// Sign in (P1-12). Email and password go to the same-origin proxy; the session is a cookie the browser keeps (httpOnly:
// this page never sees it). After a successful sign-in the person goes to a FIXED internal route, never to an address
// taken from the request: `/invite` when an invitation token is waiting in memory, else `/orgs`.
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { Field, Notice, PageHeading, SubmitButton } from "../../../components/ui";
import { api, isAbort, isApiError } from "../../../lib/api";
import { genericErrorMessage } from "../../../lib/messages";
import { peekPendingInvitation } from "../../../lib/pending-invitation";
import { fieldMessage, validateEmail, type FieldError } from "../../../lib/validation";
import { useAbortScope } from "../../../lib/use-abort-scope";

export default function SignInPage() {
  const router = useRouter();
  const scope = useAbortScope();
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{ email?: FieldError; password?: FieldError }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const next = {
      ...(validateEmail(email) !== null ? { email: validateEmail(email) as FieldError } : {}),
      ...(password === "" ? { password: "required" as const } : {}),
    };
    setErrors(next);
    setFailure(null);
    if (next.email !== undefined) return void emailRef.current?.focus();
    if (next.password !== undefined) return void passwordRef.current?.focus();

    setBusy(true);
    try {
      await api.signIn(email.trim(), password, { signal: scope() });
      setPassword("");
      router.replace(peekPendingInvitation() !== null ? "/invite" : "/orgs");
    } catch (error) {
      if (isAbort(error)) return;
      setFailure(
        isApiError(error) && error.status === 401
          ? "The email or password is not right."
          : genericErrorMessage(error),
      );
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="sign-in-heading" className="card">
      <PageHeading id="sign-in-heading">Sign in</PageHeading>
      <Notice kind="error" message={failure} />
      <form onSubmit={(event) => void onSubmit(event)} noValidate className="form">
        <Field
          label="Email"
          type="email"
          name="email"
          autoComplete="username"
          inputMode="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          inputRef={emailRef}
          error={errors.email !== undefined ? fieldMessage(errors.email) : null}
        />
        <Field
          label="Password"
          type="password"
          name="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          inputRef={passwordRef}
          error={errors.password !== undefined ? fieldMessage(errors.password) : null}
        />
        <SubmitButton busy={busy} busyText="Signing in…">
          Sign in
        </SubmitButton>
      </form>
      <p className="help">
        Invited to an organisation? Open the link you were given. Forgot your password? Ask an Admin
        of your organisation for a reset link.
      </p>
    </section>
  );
}
