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

Edit data is offered on data layers only. Every other item type (map, app,
dashboard, form, map book and the rest) takes View, Download or Manage.
The upgrade converts existing edit shares on those types to Manage, so
co-authoring an owner already chose keeps working. Edit shares on data layers
stay Edit data.

## Checks in code

- `SharingService.canConfigure`: owner, org admin or a live Manage share.
- `SharingService.canEdit` on a data layer: its records (the record routes).
- `SharingService.canAdmin`: owner or org admin (delete, reassign, share,
  open data, assistant edit opt-in, credential target).
- `ItemsService.update`, `assertCanConfigure`, rename field, replace from file,
  offline areas, AI revise, snapshots and PostGIS probe use `canConfigure`.
- `permission-matrix.spec.ts` covers every item type against every way of
  holding the item.
