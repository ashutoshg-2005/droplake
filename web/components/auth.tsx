"use client";
// Sign in, sign up, confirm email, reset password: one gate, five modes, all against the Cognito user pool API.
import { useEffect, useRef, useState } from "react";
import { AuthError, cognito, currentUser, passwordSignIn } from "@/lib/client";

type Mode = "sign-in" | "sign-up" | "confirm" | "forgot" | "reset";

const COPY: Record<Mode, { title: string; lead: string; button: string; busy: string }> = {
  "sign-in": { title: "Sign in", lead: "Your uploads, tables and runs are where you left them.", button: "Sign in", busy: "Signing in…" },
  "sign-up": { title: "Create an account", lead: "An email and a password. Then put your first CSV on the line.", button: "Create account", busy: "Creating account…" },
  confirm: { title: "Check your email", lead: "We sent a 6-digit code. It proves the address is yours.", button: "Confirm email", busy: "Confirming…" },
  forgot: { title: "Reset your password", lead: "We'll email you a code to set a new one.", button: "Email me a code", busy: "Sending code…" },
  reset: { title: "Set a new password", lead: "Enter the code from your email and choose a new password.", button: "Save and sign in", busy: "Saving…" },
};

// the journey this mode is part of, and which stop the visitor is at
const JOURNEY: Record<Mode, [string[], number]> = {
  "sign-in": [["Sign in", "Drop a CSV", "Query your table"], 0],
  "sign-up": [["Create account", "Confirm email", "Drop a CSV"], 0],
  confirm: [["Create account", "Confirm email", "Drop a CSV"], 1],
  forgot: [["Get a code", "New password", "Back to your jobs"], 0],
  reset: [["Get a code", "New password", "Back to your jobs"], 1],
};

// must match the user pool's password policy in infra/api.tf
const RULES: [string, (p: string) => boolean][] = [
  ["10 or more characters", (p) => p.length >= 10],
  ["a lowercase letter", (p) => /[a-z]/.test(p)],
  ["a number", (p) => /\d/.test(p)],
];

/** Cognito's error types, said in plain words with the way out. */
function explain(e: unknown): string {
  if (!(e instanceof AuthError)) return e instanceof Error ? e.message : String(e);
  switch (e.type) {
    case "NotAuthorizedException":
      return /attempts|limit/i.test(e.message) ? "Too many tries. Wait a few minutes, then sign in again." : "That email and password don't match. Check both, or reset your password.";
    case "UsernameExistsException": return "There's already an account for this email. Sign in instead.";
    case "InvalidPasswordException": return "That password doesn't meet the rules below.";
    case "CodeMismatchException": return "That code isn't right. Check the latest email from DropLake.";
    case "ExpiredCodeException": return "That code has expired. Send a new one.";
    case "LimitExceededException":
    case "TooManyRequestsException": return "Too many attempts. Wait a few minutes and try again.";
    case "InvalidParameterException": return /email/i.test(e.message) ? "Enter a valid email address." : e.message;
    case "CodeDeliveryFailureException": return "We couldn't send the email. Check the address and try again.";
    default: return e.message;
  }
}

/** Only same-site paths, so ?next= can't send anyone to another site. */
const safeNext = (n: string | null) => (n && n.startsWith("/") && !n.startsWith("//") ? n : "/");

export function Gate() {
  const [mode, setMode] = useState<Mode>("sign-in");
  const [next, setNext] = useState("/");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const to = safeNext(q.get("next"));
    setNext(to);
    if (q.get("mode") === "sign-up") setMode("sign-up");
    currentUser().then((u) => u && location.replace(to)); // already signed in: straight through
  }, []);

  function go(m: Mode, message = "") {
    setMode(m);
    setError("");
    setNote(message);
    setCode("");
    if (m === "sign-up" || m === "reset") setPassword("");
    requestAnimationFrame(() => title.current?.focus()); // screen readers hear the new step
  }

  async function finish(pw: string) {
    await passwordSignIn(email.trim(), pw);
    location.replace(next);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const user = email.trim();
    try {
      if (mode === "sign-in") {
        try {
          await finish(password);
        } catch (err) {
          if (err instanceof AuthError && err.type === "UserNotConfirmedException") {
            await cognito("ResendConfirmationCode", { Username: user });
            return go("confirm", `This email isn't confirmed yet. We sent a new code to ${user}.`);
          }
          if (err instanceof AuthError && err.type === "PasswordResetRequiredException") {
            await cognito("ForgotPassword", { Username: user });
            return go("reset", `Your password needs resetting. We sent a code to ${user}.`);
          }
          throw err;
        }
      } else if (mode === "sign-up") {
        if (!RULES.every(([, ok]) => ok(password))) throw new Error("Your password doesn't meet the rules below yet.");
        await cognito("SignUp", { Username: user, Password: password, UserAttributes: [{ Name: "email", Value: user }] });
        go("confirm", `Code sent to ${user}.`);
      } else if (mode === "confirm") {
        await cognito("ConfirmSignUp", { Username: user, ConfirmationCode: code.trim() });
        if (password) await finish(password);
        else go("sign-in", "Email confirmed. Sign in to continue.");
      } else if (mode === "forgot") {
        await cognito("ForgotPassword", { Username: user });
        go("reset", `If there's an account for ${user}, a code is on its way.`);
      } else {
        if (!RULES.every(([, ok]) => ok(password))) throw new Error("Your new password doesn't meet the rules below yet.");
        await cognito("ConfirmForgotPassword", { Username: user, ConfirmationCode: code.trim(), Password: password });
        await finish(password);
      }
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setError("");
    try {
      await cognito(mode === "confirm" ? "ResendConfirmationCode" : "ForgotPassword", { Username: email.trim() });
      setNote(`New code sent to ${email.trim()}.`);
    } catch (err) {
      setError(explain(err));
    }
  }

  const c = COPY[mode];
  const [stops, at] = JOURNEY[mode];
  const newPassword = mode === "sign-up" || mode === "reset";
  const askCode = mode === "confirm" || mode === "reset";
  const askPassword = mode === "sign-in" || newPassword;

  return (
    <div className="gate">
      <section className="gate-sign" aria-labelledby="gate-title">
        <div className="gate-sign-in">
          <h1 id="gate-title" ref={title} tabIndex={-1}>{c.title}</h1>
          <p className="gate-lead">{c.lead}</p>
          <ol className="gate-line" aria-label="Your steps">
            {stops.map((s, i) => (
              <li key={s} className={i < at ? "done" : i === at ? "here" : ""} aria-current={i === at ? "step" : undefined}>
                <span className="dot" aria-hidden="true" />
                <span>{s}</span>
              </li>
            ))}
          </ol>
        </div>
        <p className="gate-foot">Every file, table and run is visible only to the account that uploaded it. IAM enforces that, not app code.</p>
      </section>

      <section className="gate-form">
        <form onSubmit={submit}>
          {note && <p className="gate-note" role="status">{note}</p>}
          {error && <p className="alert" role="alert">{error}</p>}

          {(mode === "sign-in" || mode === "sign-up" || mode === "forgot") && (
            <div className="field">
              <label htmlFor="email">Email</label>
              <input id="email" type="email" name="email" autoComplete={mode === "sign-up" ? "email" : "username"} required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus spellCheck={false} />
            </div>
          )}
          {askCode && (
            <div className="field">
              <label htmlFor="code">Code from your email</label>
              <input id="code" className="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
            </div>
          )}
          {askPassword && (
            <div className="field">
              <label htmlFor="pw">{mode === "reset" ? "New password" : "Password"}</label>
              <div className="pw">
                <input id="pw" type={show ? "text" : "password"} name="password" autoComplete={newPassword ? "new-password" : "current-password"} required value={password} onChange={(e) => setPassword(e.target.value)} aria-describedby={newPassword ? "pw-rules" : undefined} />
                <button type="button" className="pw-toggle" onClick={() => setShow(!show)} aria-pressed={show}>
                  {show ? "Hide" : "Show"}
                </button>
              </div>
              {newPassword && (
                <ul id="pw-rules" className="pw-rules" aria-label="Password rules">
                  {RULES.map(([rule, ok]) => (
                    <li key={rule} className={ok(password) ? "met" : ""}>
                      <span className="dot" aria-hidden="true" />
                      {rule}
                      <span className="sr-only">{ok(password) ? " (met)" : " (not yet)"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {mode === "sign-in" && (
            <button type="button" className="gate-aside" onClick={() => go("forgot")}>
              Forgot your password?
            </button>
          )}

          <button className="btn btn-black gate-submit" disabled={busy}>
            {busy ? c.busy : c.button}
            {!busy && (
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path d="M3 9h11M10 4.5 14.5 9 10 13.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
          </button>

          <p className="gate-switch">
            {mode === "sign-in" && <>New to DropLake? <button type="button" onClick={() => go("sign-up")}>Create an account</button></>}
            {mode === "sign-up" && <>Already have an account? <button type="button" onClick={() => go("sign-in")}>Sign in</button></>}
            {askCode && <>No email? Check spam, or <button type="button" onClick={resend}>send a new code</button></>}
            {mode === "forgot" && <>Remembered it? <button type="button" onClick={() => go("sign-in")}>Sign in</button></>}
          </p>
        </form>
      </section>
    </div>
  );
}
