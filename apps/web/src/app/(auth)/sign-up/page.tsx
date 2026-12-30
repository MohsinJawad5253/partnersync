"use client";
// Sign up from an invitation (P1-12). The invitation token is read from the URL fragment (`/sign-up#<token>`), removed
// from the address bar at once and kept in memory only. It is shown as the organisation and role it grants (the email is
// masked by the API) and is sent with the sign-up call in the `x-invitation-token` header. After sign-up the person is
// taken to the accept page, which accepts at once: it is the one place that explains every refusal of the API.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { Field, Notice, PageHeading, SubmitButton } from "../../../components/ui";
import { api, isAbort, isApiError } from "../../../lib/api";
import { formatDateTime, roleLabel } from "../../../lib/labels";
import { genericErrorMessage } from "../../../lib/messages";
import { requestAutoAccept } from "../../../lib/pending-invitation";
import { useAbortScope } from "../../../lib/use-abort-scope";
import { useInvitationPreview } from "../../../lib/use-invitation-preview";
import { useInvitationToken } from "../../../lib/use-invitation-token";
import {
  fieldMessage,
  PASSWORD_RULE_TEXT,
  validateEmail,
  validateName,
  validateNewPassword,
  type FieldError,
} from "../../../lib/validation";

type Errors = { name?: FieldError; email?: FieldError; password?: FieldError };

export default function SignUpPage() {
  const router = useRouter();
  const scope = useAbortScope();
  const invitation = useInvitationToken();
  const { state: preview, retry } = useInvitationPreview(invitation.token);
  const nameRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || invitation.token === null) return;
    const next: Errors = {};
    const nameError = validateName(name);
    const emailError = validateEmail(email);
    const passwordError = validateNewPassword(password);
    if (nameError !== null) next.name = nameError;
    if (emailError !== null) next.email = emailError;
    if (passwordError !== null) next.password = passwordError;
    setErrors(next);
    setFailure(null);
    setExists(false);
    if (next.name !== undefined) return void nameRef.current?.focus();
    if (next.email !== undefined) return void emailRef.current?.focus();
    if (next.password !== undefined) return void passwordRef.current?.focus();

    setBusy(true);
    try {
      await api.signUp(
        {
          name: name.trim(),
          email: email.trim(),
          password,
          invitationToken: invitation.token,
        },
        { signal: scope() },
      );
      setPassword("");
      // The account exists and the session cookie is set. The accept page takes it from here.
      invitation.handOff();
      requestAutoAccept();
      router.replace("/invite");
    } catch (error) {
      if (isAbort(error)) return;
      if (isApiError(error) && error.status === 422) {
        setExists(true);
        setFailure("An account with this email already exists.");
      } else if (isApiError(error) && error.status === 400) {
        setFailure(
          "The invitation could not be used to create this account. Check that the email is the one the invitation was sent to and that the link is still valid.",
        );
      } else {
        setFailure(genericErrorMessage(error));
      }
      setBusy(false);
    }
  }

  function goToSignIn() {
    invitation.handOff();
    router.push("/sign-in");
  }

  return (
    <section aria-labelledby="sign-up-heading" className="card">
      <PageHeading id="sign-up-heading">Create your account</PageHeading>

      {!invitation.ready || preview.status === "loading" ? (
        <p role="status">Checking your invitation…</p>
      ) : invitation.token === null ? (
        <>
          <Notice
            kind="info"
            message="Creating an account needs an invitation link."
            focusOnAppear={false}
          />
          <p>
            Ask an Admin of your organisation to send you an invitation link, then open it. If you
            already have an account, <Link href="/sign-in">sign in</Link>.
          </p>
        </>
      ) : preview.status === "invalid" ? (
        <>
          <Notice
            kind="error"
            message="This invitation is not valid. It may have expired, been withdrawn or already been used."
          />
          <p>Ask an Admin for a new invitation link.</p>
        </>
      ) : preview.status === "error" ? (
        <>
          <Notice kind="error" message={preview.message} />
          <button type="button" className="button" onClick={retry}>
            Try again
          </button>
        </>
      ) : preview.status === "ready" ? (
        <>
          <p className="summary">
            You are invited to <strong>{preview.preview.organizationName}</strong> as{" "}
            <strong>{roleLabel(preview.preview.role)}</strong>. The invitation is for{" "}
            <strong>{preview.preview.maskedEmail}</strong> and is valid until{" "}
            {formatDateTime(preview.preview.expiresAt)}. Use that email address.
          </p>
          <Notice kind="error" message={failure}>
            {exists ? (
              <p>
                <button type="button" className="button" onClick={goToSignIn}>
                  Sign in and accept the invitation
                </button>
              </p>
            ) : null}
          </Notice>
          <form onSubmit={(event) => void onSubmit(event)} noValidate className="form">
            <Field
              label="Your name"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              inputRef={nameRef}
              error={errors.name !== undefined ? fieldMessage(errors.name) : null}
            />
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
              autoComplete="new-password"
              hint={PASSWORD_RULE_TEXT}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              inputRef={passwordRef}
              error={errors.password !== undefined ? fieldMessage(errors.password) : null}
            />
            <SubmitButton busy={busy} busyText="Creating your account…">
              Create account
            </SubmitButton>
          </form>
          <p className="help">
            Already have an account?{" "}
            <button type="button" className="link-button" onClick={goToSignIn}>
              Sign in and accept the invitation
            </button>
          </p>
        </>
      ) : null}
    </section>
  );
}
