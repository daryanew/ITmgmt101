"use client";

// The records behind one count of the dashboard, with the same filters.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { periodText } from "@/components/scheduling/period";
import { EmptyState, PageTitle, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatRange } from "@/lib/client/format";
import type { getDashboardList } from "@/lib/dashboard/service";
import { DASHBOARD_LISTS, type DashboardList } from "@/lib/dashboard/types";
import { filterQuery, withQuery } from "./filters";

type View = Awaited<ReturnType<typeof getDashboardList>>;

export function DashboardListView() {
  const params = useSearchParams();
  const type = params.get("type") ?? "";
  const filters = filterQuery(params);
  const query = new URLSearchParams(filters);
  query.set("type", type);
  const page = params.get("page");
  if (page) query.set("page", page);
  const report = useData<View>(`/api/dashboard/items?${query}`);
  const title = Object.hasOwn(DASHBOARD_LISTS, type) ? DASHBOARD_LISTS[type as DashboardList] : "Dashboard list";
  const toPage = (n: number) => `/dashboard/items?${new URLSearchParams([...new URLSearchParams(filters), ["type", type], ["page", String(n)]])}`;

  return (
    <>
      <PageTitle detail={report.data ? `${periodText(report.data.period)} · ${report.data.total} in total` : undefined} eyebrow="DASHBOARD" title={title}>
        <Link className="button-secondary" href={withQuery("/", filters)}>
          Back to the dashboard
        </Link>
      </PageTitle>
      <Query query={report}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState>Nothing here for these filters.</EmptyState>
          ) : (
            <>
              <ul className="plain-list">
                {data.items.map((item) => (
                  <li key={item.id}>
                    <Link className="item" href={item.href}>
                      <h2>{item.title}</h2>
                      {item.subtitle && <p>{item.subtitle}</p>}
                      {item.startsAt && item.endsAt && <p className="muted">{formatRange(item.startsAt, item.endsAt)}</p>}
                      {item.note && <p>{item.note}</p>}
                    </Link>
                  </li>
                ))}
              </ul>
              {data.total > data.pageSize && (
                <nav aria-label="Pages" className="row spread pager">
                  <span className="muted">
                    Page {data.page} of {Math.ceil(data.total / data.pageSize)}
                  </span>
                  <span className="row">
                    {data.page > 1 && (
                      <Link className="text-link" href={toPage(data.page - 1)}>
                        Previous
                      </Link>
                    )}
                    {data.page * data.pageSize < data.total && (
                      <Link className="text-link" href={toPage(data.page + 1)}>
                        Next
                      </Link>
                    )}
                  </span>
                </nav>
              )}
            </>
          )
        }
      </Query>
    </>
  );
}
