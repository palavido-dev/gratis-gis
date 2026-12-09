// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MyOrganization } from '@/lib/my-organizations';

/** The addresses of the organizations a person belongs to, as links. */
export function MyOrganizationsList({ orgs }: { orgs: MyOrganization[] }) {
  return (
    <ul className="mt-3 divide-y divide-border rounded-md border border-border">
      {orgs.map((o) =>
        o.url ? (
          <li key={o.slug}>
            <a
              href={o.url}
              className="flex items-center justify-between gap-3 px-3 py-2 text-sm text-ink-0 hover:bg-surface-2"
            >
              <span className="truncate font-medium">{o.name}</span>
              <span className="truncate text-xs text-muted">{new URL(o.url).host}</span>
            </a>
          </li>
        ) : null,
      )}
    </ul>
  );
}
