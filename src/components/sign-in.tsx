"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

type TelegramWebApp = {
  initData: string;
  ready: () => void;
  expand: () => void;
};

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

export function SignIn() {
  const [message, setMessage] = useState("Open this workspace from the IOSIS Telegram app to sign in.");

  useEffect(() => {
    const webApp = window.Telegram?.WebApp;
    if (!webApp?.initData) return;

    webApp.ready();
    webApp.expand();

    void fetch("/api/auth/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: webApp.initData }),
    })
      .then(async (response) => {
        if (response.ok) {
          window.location.reload();
          return;
        }

        const result: { error?: string } = await response.json();
        setMessage(result.error ?? "Unable to sign in. Please try again.");
      })
      .catch(() => setMessage("Unable to reach the sign-in service. Please try again."));
  }, []);

  return (
    <main className="login-shell">
      <div className="login-panel">
        <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
        <div className="login-content">
          <p className="eyebrow">YOUR TEAM, IN SYNC</p>
          <h1>Operations,<br />with a clearer view.</h1>
          <p className="subheading">A shared workspace for the people and work that keep IOSIS moving.</p>
          <div className="login-notice" role="status">
            <span className="notice-dot" />
            {message}
          </div>
        </div>
        <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
      </div>
      <aside className="login-aside" aria-hidden="true">
        <div className="orbit orbit-one" />
        <div className="orbit orbit-two" />
        <div className="orbit orbit-three" />
        <div className="aside-copy">
          <span>ONE CONNECTED WORKSPACE</span>
          <p>From people<br />to equipment<br />to every operation.</p>
        </div>
        <span className="aside-coordinate">41°18&apos; N&nbsp;&nbsp; 69°16&apos; E</span>
      </aside>
    </main>
  );
}
