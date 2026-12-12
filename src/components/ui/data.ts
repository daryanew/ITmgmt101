"use client";

import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/client/api";

/** One GET. The URL is the cache key; null waits. */
export function useData<T>(url: string | null) {
  return useQuery<T, ApiError>({
    queryKey: [url],
    queryFn: () => api.get<T>(url as string),
    enabled: url !== null,
    placeholderData: keepPreviousData,
  });
}

/**
 * A cursor-paged GET. `url` already has a query string. With `all`, every page
 * is read, for views that must be complete. A failed page stops the reading
 * until the user asks again: nothing is retried automatically.
 */
export function usePages<T extends { nextCursor: string | null }>(url: string, all = false) {
  const query = useInfiniteQuery<T, ApiError, InfiniteData<T>, string[], string>({
    queryKey: ["pages", url],
    queryFn: ({ pageParam }) => api.get<T>(pageParam ? `${url}&cursor=${pageParam}` : url),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (all && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [all, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
  return query;
}

export type ActionState = {
  pending: boolean;
  error: ApiError | null;
  notice: string;
  run: <T>(write: () => Promise<T>, done?: string | ((result: T) => string)) => Promise<T | null>;
  clear: () => void;
};

/**
 * A write. A second call is ignored while one is running, nothing is retried,
 * and every outcome reloads the data, so an uncertain or refused write is
 * followed by what the server now holds.
 */
export function useAction(): ActionState {
  const client = useQueryClient();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState("");

  const run = useCallback(
    async <T>(write: () => Promise<T>, done?: string | ((result: T) => string)) => {
      if (busy.current) return null;
      busy.current = true;
      setPending(true);
      setError(null);
      setNotice("");
      try {
        const result = await write();
        await client.invalidateQueries();
        setNotice(typeof done === "function" ? done(result) : (done ?? ""));
        return result;
      } catch (caught) {
        await client.invalidateQueries();
        setError(caught instanceof ApiError ? caught : new ApiError("Something went wrong.", 0, "UNKNOWN"));
        return null;
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [client],
  );
  const clear = useCallback(() => {
    setError(null);
    setNotice("");
  }, []);

  return { pending, error, notice, run, clear };
}
