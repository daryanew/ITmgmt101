/** Initials of a person; decorative, the name is always written next to it. */
export function Avatar({ name, size }: { name: string; size?: "large" }) {
  const words = name.replace(/\(.*?\)/g, "").trim().split(/\s+/);
  const initials = `${words[0]?.[0] ?? ""}${words.length > 1 ? words[words.length - 1][0] : ""}`.toUpperCase();
  return (
    <span aria-hidden="true" className={size ? "avatar avatar-large" : "avatar"} data-initials={initials} />
  );
}
