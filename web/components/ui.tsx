"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { currentUser, signIn, signOut, type Session } from "@/lib/client";
import { Landing } from "@/components/landing";

// pages reached from inside a section light up that section's nav item
const SECTION: Record<string, string> = {
  "/job/": "/", "/lineage/": "/", "/rejected/": "/lake/", "/table/": "/lake/", "/monitoring/": "/warehouse/",
};

function Mark() {
  return (
    <Link href="/" className="mark">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <rect width="22" height="22" rx="4" fill="var(--yellow)" />
        <path d="M4 11h14" stroke="var(--black)" strokeWidth="3" />
        <circle cx="11" cy="11" r="3.6" fill="var(--yellow)" stroke="var(--black)" strokeWidth="2.6" />
      </svg>
      DropLake
    </Link>
  );
}

/** Signed-out visitors get the public landing; everything else needs a Cognito session. */
export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const [state, setState] = useState<{ user: Session | null; ready: boolean }>({ user: null, ready: false });

  useEffect(() => {
    currentUser()
      .then((user) => setState({ user, ready: true }))
      .catch(() => setState({ user: null, ready: true }));
  }, [path]);

  if (path.startsWith("/auth")) {
    return (
      <>
        <header className="band">
          <div className="wrap band-row">
            <Mark />
            <Link href="/" className="band-link">Back to the overview</Link>
          </div>
        </header>
        <main>{children}</main>
      </>
    );
  }

  if (!state.ready || !state.user) {
    return (
      <>
        <header className="band">
          <div className="wrap band-row">
            <Mark />
            <button className="btn btn-yellow btn-small" onClick={() => signIn("/")} disabled={!state.ready}>
              Sign in
            </button>
          </div>
        </header>
        {state.ready ? <Landing /> : <main className="page" aria-busy="true" />}
      </>
    );
  }

  const slashed = path.endsWith("/") ? path : `${path}/`;
  const section = SECTION[slashed] ?? slashed;
  const nav: [string, string][] = [
    ["/", "Upload & jobs"],
    ["/query/", "Query"],
    ["/lake/", "Lake"],
    ["/warehouse/", "Warehouse"],
    ["/health/", "Health"],
    ["/cost/", "Cost"],
  ];
  return (
    <>
      <header className="band">
        <div className="wrap band-row">
          <Mark />
          <nav aria-label="Main">
            {nav.map(([href, label]) => (
              <Link key={href} href={href} aria-current={section === href ? "page" : undefined}>
                {label}
              </Link>
            ))}
          </nav>
          <span className="who">
            <span className="who-email">{state.user.email}</span>
            <button className="band-link" onClick={() => signOut()}>
              Sign out
            </button>
          </span>
        </div>
      </header>
      <main className="page wrap">{children}</main>
    </>
  );
}

const STATUS: Record<string, [string, string]> = {
  READY: ["ok", "Ready"],
  SUCCEEDED: ["ok", "Passed"],
  FAILED: ["bad", "Failed"],
  RUNNING: ["live", "Running"],
  UPLOADING: ["live", "Uploading"],
  QUEUED: ["live", "Queued"],
  REDRIVEN: ["live", "Redriven"],
  LOADED: ["ok", "Loaded"],
  LOADING: ["live", "Loading"],
  STOPPED: ["bad", "Stopped"],
  TIMEOUT: ["bad", "Timed out"],
  ERROR: ["bad", "Error"],
  STARTING: ["live", "Starting"],
  STOPPING: ["live", "Stopping"],
  WAITING: ["live", "Waiting"],
  AVAILABLE: ["ok", "Available"],
  OK: ["ok", "OK"],
  ALARM: ["bad", "Alarm"],
  INSUFFICIENT_DATA: ["", "No data"],
};

export function Status({ value }: { value?: string }) {
  const [cls, word] = STATUS[value ?? ""] ?? ["", value ?? "Unknown"];
  return (
    <span className={`status ${cls}`}>
      <span className="status-dot" aria-hidden="true" />
      {word}
    </span>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="alert">
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}
