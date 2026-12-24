# Item permissions

Who may change what on an item. The rule: **changing an item's settings,
schema or configuration takes the owner, an org admin, or a Manage share.
An edit share covers a data layer's records only.**

## Share levels

| Level (stored as) | View and use | Download | Edit records | Change settings and schema | Delete, reassign, share |
| --- | --- | --- | --- | --- | --- |
| View (`view`) | yes | no | no | no | no |
| Download (`download`) | yes | yes | no | no | no |
| Edit data (`edit`, data layers only) | yes | yes | yes, within the share's row and area limits | no | no |
| Manage (`admin`) | yes | yes | yes | yes | no |
| Owner or org admin | yes | yes | yes | yes | yes |

This is the one place the share levels are defined. The stored values are
`view`, `download`, `edit` and `admin` (the `SharePermission` enum in
`apps/portal-api/prisma/schema.prisma`). `docs/data-model.md` and
`ARCHITECTURE.md` point here.

Edit data is offered on data layers only. Every other item type (map, app,
dashboard, form, map book and the rest) takes View, Download or Manage.
The upgrade converts existing edit shares on those types to Manage, so
co-authoring an owner already chose keeps working. Edit shares on data layers
stay Edit data.

## Beyond a named share

- **Owner.** The person who owns the item can do everything to it.
- **Org admin.** An admin of the item's organization can do everything to
  items in that organization.
- **Organization-wide and public access.** An item whose access is `org`
  can be read and downloaded by every member of its organization, with no
  share at all. A `public` item can be read by anyone, including visitors
  who are not signed in, through the map and the public feature API, which
  returns every row page by page (with user ids removed). Anyone signed in
  can download it. Visitors who are not signed in get download files only
  when the item is also marked as open data. Each of these two tiers can
  carry its own area limit on the item. Guests of an organization
  are not in the organization-wide tier: a guest reaches an item only through
  a share to them or to a group they are in, or because it is public. Access
  never grants edit.
- **Expiry.** A share can carry an expiry time. After it, the share grants
  nothing.

## Limits on a share

A share to a data layer can carry two limits. Both apply to what the person
reads and to what they write.

| Limit | Values | Effect |
| --- | --- | --- |
| Rows (`rowScope`) | `all` (default) or `own` | `own`: the person sees and edits only the records they created. |
| Edit rows (`editRowScope`) | unset, `all` or `own` | When set, `rowScope` governs reading only and this governs editing. For example read `all`, edit `own`: see every neighbour's record, change only your own. |
| Area (`geoLimit`, or a shared boundary item) | none or a polygon | Only features inside the area are visible and editable. A table without a location is hidden from a person whose access carries an area limit, unless it is a child table of a located parent. |

**These limits only narrow access when the person has no wider path to the
layer.** If the layer is also shared with the whole organization or made
public, those tiers give everyone every row (inside their own area limit, if
any), and a share's own-records limit does nothing. To restrict people to
their own records, keep the layer private and share it by name.

Owners and org admins are exempt from these limits. When a person holds
several shares (directly and through groups), the most permissive scope
applies. A layer's own editing policy and an optional own-edit window can
narrow editing further but never widen it. Hiding individual columns from a
reader is not built; see [sharing-granularity.md](sharing-granularity.md).

## Checks in code

- `SharingService.canConfigure`: owner, org admin or a live Manage share.
- `SharingService.canEdit` on a data layer: its records (the record routes).
- `SharingService.canAdmin`: owner or org admin (delete, reassign, share,
  open data, assistant edit opt-in, credential target).
- `ItemsService.update`, `assertCanConfigure`, rename field, replace from file,
  offline areas, AI revise, snapshots and PostGIS probe use `canConfigure`.
- `permission-matrix.spec.ts` covers every item type against every way of
  holding the item.
