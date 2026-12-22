# Product usage data

**Binturong ships with product usage telemetry off and without a destination.** On a default
install, nothing described on this page is sent. [About this fork](../../FORK.md#user-data) has the
full statement.

Binturong keeps the inherited telemetry mechanism only so that an operator who wants usage numbers
for their own team can point them at their own account. Reports are sent only when all three are set
in the server's environment:

- `T3CODE_TELEMETRY_ENABLED=true`
- `T3CODE_POSTHOG_KEY`: your own project key
- `T3CODE_POSTHOG_HOST`: your own ingest host

Binturong does not ship the upstream T3 Code key or ingest host, and the switch alone sends
nothing.

## Product events

When a destination is configured, the server sends product usage events to it, associated with a
hashed installation identifier. To count how many installations one person uses, the server can also
send hashed account identifiers: the T3 Connect account, your OpenAI and Claude accounts when you
are signed in, and a random identifier for each device that connects. The endpoint keeps a copy of
each event. Events include the provider, model, reasoning effort, permission mode, turn and request
results, duration, release channel, and token counts when available. Child-agent token counts are
reported separately from the main agent's. Model names are sent only when they appear in a
provider's public model list.

Product events do not include prompts, responses, file contents, authentication tokens, conversation
IDs, raw provider events, or child-agent output.

## Upstream-only channels

Three channels in the inherited code belong to the upstream hosted service. Binturong builds do not
connect to it, so they carry nothing and send nothing:

- **Relay connection diagnostics.** Upstream sends relay connection traces to Axiom to diagnose T3
  Connect connectivity. A Binturong build has no trace endpoint. If you deploy your own relay and
  configure tracing, relay tracing follows `T3CODE_TELEMETRY_ENABLED` and also stops when
  `T3CODE_OTEL_SDK_DISABLED` or `OTEL_SDK_DISABLED` turns OpenTelemetry export off.
- **Mobile app diagnostics.** The upstream iOS and Android apps send crash reports and startup
  timings through the T3 Connect relay. Binturong publishes no mobile app. The web UI in a phone
  browser sends nothing on its own.
- **Agent activity for mobile notifications.** Upstream's **Publish agent activity** setting sends
  project and thread titles, model names, and activity status to the T3 Connect relay for
  [mobile notifications](./mobile-notifications.md). With no relay configured, the setting has
  nothing to publish to.

The desktop app reads `T3CODE_TELEMETRY_ENABLED` from your shell profile (for example `~/.zshrc`)
on macOS and Linux, so export it there and restart the app. On Windows, set it as a user environment
variable. The web app in a browser does not read these environment variables.

An administrator can turn product events and relay tracing off in the server and desktop app with a
[managed policy](./managed-policy.md#other-capabilities).

## Export diagnostics to your own receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings > Maintenance > Diagnostics**, select an environment, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart that environment's server. The receiver must be reachable from the server's machine.
**Test** sends an empty export from the server to check an endpoint before or after you save it;
saved endpoints are checked when the section opens. Checks send authentication headers only to
the signal's currently running endpoint and do not follow redirects. To check a new endpoint
that requires authentication, save it and restart the server first.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` environment variables override the saved
settings. An overridden signal shows **Set by environment** and names the variable that set it, and its
**Test** checks the running endpoint instead of the field. For endpoints saved here or set with `T3CODE_OTLP_*_URL`, set `T3CODE_OTLP_HEADERS` for
receivers that need authentication and `T3CODE_OTLP_PROTOCOL=http/protobuf` for receivers that do
not accept JSON. An endpoint set with `OTEL_EXPORTER_OTLP_*` takes its headers and protocol from
`OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_PROTOCOL` instead.
