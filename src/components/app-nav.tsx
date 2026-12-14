"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import type { NavItem } from "@/components/app-header";
import { NavLinks } from "@/components/nav-links";
import { Icon } from "@/components/ui/icons";

/** The main navigation. `collapsible`: phones open it with a menu button. */
export function AppNav({ items, collapsible }: { items: NavItem[]; collapsible: boolean }) {
  const [open, setOpen] = useState(false);
  const path = usePathname();
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);

  if (!collapsible) return <NavLinks className="app-nav app-nav-worker" items={items} label="Main" />;
  return (
    <>
      <button aria-expanded={open} className="menu-button" onClick={() => setOpen(!open)} type="button">
        <Icon name={open ? "close" : "menu"} />
        Menu
      </button>
      <NavLinks className={open ? "app-nav app-nav-open" : "app-nav"} items={items} label="Main" />
    </>
  );
}
