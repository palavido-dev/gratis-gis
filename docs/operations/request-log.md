# Logs for a security tool (SIEM)

GratisGIS can write three kinds of record that a log tool such as Microsoft
Sentinel, Splunk or Grafana Loki can collect:

1. **API requests**, one JSON line each, from portal-api.
2. **Sign-in and admin events**, from Keycloak.
3. **Admin audit**, the privileged changes in Admin > Audit, which you can
   download for a date range.

Nothing here is on the public internet. Each log goes to the container
output (stdout) on your own server, and your log shipper takes it from
there.

## 1. API request log

Off by default. Turn it on in `.env.prod` (or the NAS settings) and
restart portal-api:

```
REQUEST_LOG=1
```

Each finished request writes one line like this:

```json
{"time":"2026-12-23T18:04:11.482Z","type":"http_request","requestId":"9f2c0a41d3b7e5a8","userId":"5d0c...","orgId":"a41b...","role":"editor","authKind":"jwt","method":"GET","route":"/api/items/:id","status":200,"durationMs":12.4,"clientIp":"203.0.113.9","userAgent":"Mozilla/5.0 ..."}
```

| Field | Meaning |
| --- | --- |
| `time` | When the request finished, UTC. |
| `type` | Always `http_request`, so a filter can pick these lines out of other output. |
| `requestId` | The id also sent back to the caller in the `x-request-id` header. Quote it to match a user's error report to a line. |
| `userId`, `orgId`, `role` | Who made the call and in which organization. `null` when the caller was not signed in. |
| `authKind` | How the caller proved who they are: `jwt` (a browser or app sign-in), `api_key`, `esri_token`, `custom_session`, `mcp_call`, `ai_call`, `print_read`, or `anonymous`. |
| `method`, `route` | The HTTP method and the **route pattern**, such as `/api/items/:id`. A request that matched no route is logged as `unmatched`. |
| `status`, `durationMs` | The response status and how long it took. |
| `clientIp` | The caller's address, the same one the rate limits use. Behind a gateway it follows `TRUSTED_PROXY_HOPS` (see `docs/operations/behind-a-waf.md`), including addresses that carry a port. |
| `userAgent` | The caller's user agent, cut to 200 characters. |

### What is never in it

The line has no URL, no query string, no headers other than the user agent,
and no body. The route is the pattern the server matched, so an item id, a
password sent as a query parameter (older ArcGIS clients do this), an API
key, a token or a presigned upload signature cannot reach the output. A
test plants each of these and checks that none appears
(`apps/portal-api/src/common/request-log.spec.ts`).

The cost is that an id is not in the line either. To find what a caller
touched, use the request id with the application's own records.

### Volume

A busy map makes a lot of tile requests. `REQUEST_LOG_TILES=off` leaves
tile requests out. Health checks and `/metrics` are never logged. Docker
keeps container logs without limit unless you set one; add a
`logging: {driver: json-file, options: {max-size: 50m, max-file: "5"}}`
block to the portal-api service if the log shipper is not draining it.

The first line the server writes at start-up (`Request log on`) is plain
text, not JSON. Filter on `type` to skip it.

## 2. Sign-in and admin events (Keycloak)

New installs have these on. Existing installs get them the next time
`deploy.sh` runs (VPS) or the stack starts (NAS). They record sign-ins,
failed sign-ins, sign-outs, password resets and changes, two-step
(TOTP) changes and required actions, sign-ins through an outside identity
provider, account lockouts, and every admin change to the realm.

Keycloak keeps them in its database for `KEYCLOAK_EVENTS_RETENTION_DAYS`
(default 90) and also writes each one to its container output. Admin event
details are left off on purpose, because they carry the changed object.

Successful sign-ins are logged at info (Keycloak's default is debug). To make
every Keycloak line JSON, set:

```
KEYCLOAK_LOG_CONSOLE_OUTPUT=json
```

Keycloak's logging listener writes every event it receives, not only the
types that are stored, so at info level a busy install also gets lines for
token refreshes and code exchanges (types such as `REFRESH_TOKEN` and
`CODE_TO_TOKEN`). This has not been measured on a running stack. If the
volume is a problem, keep only the lines you want in the collection rule
(for example `type="LOGIN"`, `type="LOGIN_ERROR"`, `type="LOGOUT"`, and
the password and two-step types). A `LOGIN_ERROR` line carries the name
that was typed, and people sometimes type a password there, so treat the
sign-in log as sensitive.

Keycloak does not have a separate JSON listener for events. In JSON mode
each event arrives as one JSON line whose `message` field holds
`type="LOGIN_ERROR", realmId="...", clientId="...", userId="...",
ipAddress="...", error="invalid_user_credentials"`. In KQL, `extract`
pulls the parts out (see below).

## 3. Admin audit download

Admin > Audit has a **Download the audit** box: pick a start date, an end
date and CSV or JSON lines, then Download. The file streams, so a year of
events does not wait in memory. A date alone covers the whole day, UTC.
Each download is itself written to the audit (`audit.export`).

CSV cells that start with `=`, `+`, `-` or `@` get a leading apostrophe so a
spreadsheet does not run them as formulas.

The same export from the server, for a script or a scheduled copy:

```
docker compose exec portal-api node dist/operator/operator.cli.js \
  audit:export --from 2026-12-01 --to 2026-12-31 --format json --out /tmp/audit.jsonl
```

Without `--out` it writes to standard output. On a single-organization
install it uses that organization; a hosted install needs `--org <org id>`.

The audit holds privileged changes only (users, roles, sharing, backup and
admin settings). It does not hold edits to map features. The audit is
pruned after `GRATIS_ADMIN_AUDIT_RETENTION_DAYS` (default 400), so export it
before then if you need to keep it longer.

## Sending the logs to Azure Monitor / Microsoft Sentinel

### On the Azure template (nothing to set up)

[The Azure template](../cloud/azure.md) already does this. Docker logs the
containers to the journal, the Azure Monitor agent collects the journal as
syslog (container output arrives as facility `user` at level info, which the
data collection rule takes), and it lands in the workspace's `Syslog` table.
There is no custom table. Each line is `SyslogMessage`; `ProcessName` is the
container's short id (Docker's default tag).

Two starter queries that work on that table. Many refused requests from one
address in an hour (needs `REQUEST_LOG=1`):

```kusto
Syslog
| where TimeGenerated > ago(1h) and SyslogMessage startswith "{" and SyslogMessage has '"type":"http_request"'
| extend l = parse_json(SyslogMessage)
| where toint(l.status) in (401, 403)
| summarize failures = count(), routes = dcount(tostring(l.route)) by ClientIp = tostring(l.clientIp), bin(TimeGenerated, 5m)
| where failures >= 20
| order by failures desc
```

Failed sign-ins by user and address, from Keycloak's events (Keycloak's JSON
line carries the event text in its `message` field):

```kusto
Syslog
| where TimeGenerated > ago(24h) and SyslogMessage has "LOGIN_ERROR"
| extend m = tostring(parse_json(SyslogMessage).message)
| where m startswith "type=\"LOGIN_ERROR\""
| extend UserId = extract(@'userId="([^"]*)"', 1, m),
         Ip = extract(@'ipAddress="([^"]*)"', 1, m),
         Error = extract(@'error="([^"]*)"', 1, m)
| summarize failures = count() by UserId, Ip
| order by failures desc
```

The workspace has a daily cap (`logDailyCapGb`, 2 GB by default) and
emails at 80 percent and when it is reached, because a stopped collection
would also stop the sign-in events. The `logTransformKql` setting filters the
stream before it is stored if the volume is too high. These queries were
written from the log formats and have not been run against live data yet.

### Other setups (a custom text log)

This is the pattern for a Linux VM that runs the stack with Docker. The
steps below have **not yet been run against a real Log Analytics
workspace**; treat the data collection rule as a starting point and check
it with a test line before you rely on it.

Azure Monitor Agent does not read container output directly. Docker's
default `json-file` log driver writes each line to a file wrapped like
`{"log":"<our line>\n","stream":"stdout","time":"..."}` under
`/var/lib/docker/containers/<id>/<id>-json.log`, and the agent can read
those files as a custom text log.

1. Create a Log Analytics workspace (or use the Sentinel workspace) and a
   custom table, for example `GratisGIS_CL`, with columns `TimeGenerated`
   (datetime), `RawData` (string).
2. Install Azure Monitor Agent on the VM and give the VM's managed identity
   the Monitoring Metrics Publisher role on the data collection rule.
3. Create a data collection rule with a **Custom Text Logs** source, file
   pattern `/var/lib/docker/containers/*/*-json.log`, destination the
   workspace and table above, and this transformation to keep our request
   lines and unwrap the Docker envelope:

   ```kusto
   source
   | extend d = parse_json(RawData)
   | extend l = parse_json(tostring(d.log))
   | where tostring(l.type) == "http_request"
   | project TimeGenerated = todatetime(l.time), RequestId = tostring(l.requestId),
             UserId = tostring(l.userId), OrgId = tostring(l.orgId), Role = tostring(l.role),
             AuthKind = tostring(l.authKind), Method = tostring(l.method), Route = tostring(l.route),
             Status = toint(l.status), DurationMs = toreal(l.durationMs),
             ClientIp = tostring(l.clientIp), UserAgent = tostring(l.userAgent)
   ```

   For the Keycloak events, make a second table and rule with the same
   source and a transformation that keeps the lines whose `message`
   starts with `type=`.
4. Restart nothing: the agent picks up new lines. Send one request and look
   for it in the workspace after a few minutes.

If your policy forbids reading `/var/lib/docker`, set the Docker log driver
to `journald` instead and collect it with a Syslog data collection rule.

### Starter queries for the custom tables

Many refused requests from one address in an hour (the request table):

```kusto
GratisGIS_Requests_CL
| where TimeGenerated > ago(1h) and Status in (401, 403)
| summarize failures = count(), routes = dcount(Route) by ClientIp, bin(TimeGenerated, 5m)
| where failures >= 20
| order by failures desc
```

Failed sign-ins by user and address, from the Keycloak events table:

```kusto
GratisGIS_Keycloak_CL
| where TimeGenerated > ago(24h) and RawMessage has 'type="LOGIN_ERROR"'
| extend UserId = extract(@'userId="([^"]*)"', 1, RawMessage),
         Ip = extract(@'ipAddress="([^"]*)"', 1, RawMessage),
         Error = extract(@'error="([^"]*)"', 1, RawMessage)
| summarize failures = count() by UserId, Ip
| order by failures desc
```

(`RawMessage` is the Keycloak `message` field after your transformation.
Adjust the table and column names to the ones you created.)
