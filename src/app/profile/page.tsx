import { redirect } from "next/navigation";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

/** "My profile": every signed-in employee can open their own profile. */
export default async function MyProfilePage() {
  const user = await requirePagePermission("employees.view_own");
  redirect(`/employees/${user.id}`);
}
