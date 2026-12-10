// Authorization for server-rendered pages. Pages must call these before
// loading data; hiding links in the UI is not a security check.
//  - Not signed in or unknown role -> redirect to the sign-in page.
//  - Missing permission -> 404 (does not reveal that the page exists).

import { notFound, redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/session";
import { hasPermission, parseRole, type Permission } from "@/lib/auth/permissions";
import type { AuthenticatedUser } from "@/lib/auth/authorize";

export async function requirePageUser(): Promise<AuthenticatedUser> {
  const user = await getCurrentUser();
  if (!user || !parseRole(user.role)) redirect("/");
  return user;
}

export async function requirePagePermission(permission: Permission): Promise<AuthenticatedUser> {
  const user = await requirePageUser();
  if (!hasPermission(user.role, permission)) notFound();
  return user;
}
