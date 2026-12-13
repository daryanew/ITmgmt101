"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";

type TelegramWebApp = { initData?: string; ready?: () => void; expand?: () => void };

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // No hidden retries. Data is loaded again when the app regains focus.
          queries: { retry: false, staleTime: 0, refetchOnWindowFocus: true },
          mutations: { retry: false },
        },
      }),
  );

  // Inside Telegram: tell the client the page is ready and use the full height.
  useEffect(() => {
    const app = (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp;
    if (!app?.initData) return;
    app.ready?.();
    app.expand?.();
    document.documentElement.dataset.telegram = "true";
  }, []);

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
