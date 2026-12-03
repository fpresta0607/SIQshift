import { useState, type FormEvent } from "react";

import { WebGLShader } from "@siqshift/shared/webgl-shader";
import { ClientError, type Client } from "./client.js";

export function ForgotPasswordPage({ client }: { client: Client }) {
  const [email, setEmail] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [isSent, setIsSent] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsBusy(true);
    setError(undefined);
    try {
      await client.requestPasswordReset(email.trim(), new URL("/reset-password", window.location.origin).href);
      setIsSent(true);
    } catch (failure) {
      setError(failure instanceof ClientError ? failure.message : "Something went wrong. Try again.");
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <main className="shell auth-shell">
      <WebGLShader />
      <section className="card auth-page" aria-labelledby="forgot-password-title">
        <p className="eyebrow">SIQshift</p>
        {isSent ? (
          <>
            <h1 id="forgot-password-title">Check your email</h1>
            <p className="subtle">If an account uses that email, a link to set a new password is on its way.</p>
          </>
        ) : (
          <>
            <h1 id="forgot-password-title">Reset your password</h1>
            <p className="subtle">Enter the email you sign in with and we will send you a link to set a new password.</p>
            {error && <p className="error" role="alert">{error}</p>}
            <form onSubmit={submit} aria-busy={isBusy}>
              <label>Email
                <input value={email} onChange={(event) => setEmail(event.target.value)} type="email" autoComplete="email" required autoFocus />
              </label>
              <button className="primary" type="submit" disabled={isBusy}>{isBusy ? "Sending…" : "Send reset link"}</button>
            </form>
          </>
        )}
        <a className="link" href="/?sign-in">Back to sign in</a>
      </section>
    </main>
  );
}
