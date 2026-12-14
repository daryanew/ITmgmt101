"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { NavItem } from "@/components/app-header";
import { Icon } from "@/components/ui/icons";

/** Navigation links that mark the current section. */
export function NavLinks({ items, className, label }: { items: NavItem[]; className: string; label: string }) {
  const path = usePathname();
  const current = (href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`));
  return (
    <nav aria-label={label} className={className}>
      {items.map((item) => (
        <Link aria-current={current(item.href) ? "page" : undefined} href={item.href} key={item.href}>
          <Icon name={item.icon} />
          <span>{item.label}</span>
        </Link>
      ))}
    </nav>
  );
}
