import { useState, type FormEvent } from "react";

import { WebGLShader } from "@siqshift/shared/webgl-shader";
import { ClientError, type Client } from "./client.js";

type Step = "form" | "done" | "dead";

export function ResetPasswordPage({ client, token }: { client: Client; token: string | undefined }) {
  const [newPassword, setNewPassword] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [step, setStep] = useState<Step>(token === undefined ? "dead" : "form");
  const [error, setError] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (token === undefined) return;
    setIsBusy(true);
    setError(undefined);
    try {
      await client.resetPassword({ token, newPassword });
      setNewPassword("");
      setStep("done");
    } catch (failure) {
      if (failure instanceof ClientError && failure.kind === "auth") {
        setNewPassword("");
        setStep("dead");
      } else {
        setError(failure instanceof ClientError ? failure.message : "Something went wrong. Try again.");
      }
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <main className="shell auth-shell">
      <WebGLShader />
      <section className="card auth-page" aria-labelledby="reset-password-title">
        <p className="eyebrow">SIQshift</p>
        {step === "form" && (
          <>
            <h1 id="reset-password-title">Set a new password</h1>
            <p className="subtle">Choose a password of at least 8 characters.</p>
            {error && <p className="error" role="alert">{error}</p>}
            <form onSubmit={submit} aria-busy={isBusy}>
              <label>New password
                <input value={newPassword} onChange={(event) => setNewPassword(event.target.value)} type="password" autoComplete="new-password" minLength={8} required autoFocus />
              </label>
              <button className="primary" type="submit" disabled={isBusy}>{isBusy ? "Saving…" : "Set password"}</button>
            </form>
          </>
        )}
        {step === "done" && (
          <>
            <h1 id="reset-password-title">Your password is set</h1>
            <p className="subtle">Sign in with your new password.</p>
            <a className="primary" href="/?sign-in">Sign in</a>
          </>
        )}
        {step === "dead" && (
          <>
            <h1 id="reset-password-title">This link no longer works</h1>
            <p className="subtle">Reset links work once and expire after a while. Ask for a new one.</p>
            <a className="primary" href="/forgot-password">Send a new link</a>
          </>
        )}
      </section>
    </main>
  );
}
