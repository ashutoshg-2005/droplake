"use client";
import { useEffect, useState } from "react";
import { users } from "@/lib/client";
import { ErrorBox } from "@/components/ui";

export default function Callback() {
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    users()
      .then((um) => um.signinRedirectCallback())
      .then((u) => {
        const s = typeof u.state === "string" ? u.state : "";
        const to = s.startsWith("/") && !s.startsWith("//") ? s : "/"; // same-site paths only
        location.replace(to);
      })
      .catch(setError);
  }, []);
  return error ? <ErrorBox error={error} /> : <p className="muted">Signing you in…</p>;
}
