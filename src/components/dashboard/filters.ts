// The dashboard's filters live in the address, so a drill-down list, a reload and
// the Back button keep them.

const KEYS = ["period", "date", "from", "to", "eventId", "status"];

/** The filters of an address as a query string, without the page or list type. */
export function filterQuery(params: { get: (key: string) => string | null }, changes: Record<string, string | null> = {}): string {
  const out = new URLSearchParams();
  for (const key of KEYS) {
    const value = Object.hasOwn(changes, key) ? changes[key] : params.get(key);
    if (value) out.set(key, value);
  }
  return out.toString();
}

export const withQuery = (path: string, query: string) => (query ? `${path}?${query}` : path);
