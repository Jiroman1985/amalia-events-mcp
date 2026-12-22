# T-394 · AMALia Events OAuth gateway (candidate)

## Why a sidecar

The existing production AMALia Events MCP accepts hashed, agent-specific Bearer
credentials. The ChatGPT custom connector UI offers OAuth rather than a static
Bearer secret. This isolated sidecar implements only the OAuth boundary for
`sources-peter`, forwarding MCP requests to the SAME local MCP with a dedicated
upstream Bearer credential. It neither imports the catalogue backend nor receives
Firebase credentials. The existing MCP, its image, registry entries for other
agents, duplicate gate, zone logic, ingestion budget, Firestore and other
services stay unchanged. No new EC2 or paid service is required. The sidecar uses
existing EC2 resources (capped at 256 MB/.5 CPU in the example).

This is a candidate for review, **not an authorization or deployment**. The
repository main version is not asserted to be the currently running image.
Building the gateway uses only its own context, never the main Dockerfile.

## Contract

- OAuth authorization code + PKCE S256 (official MCP SDK handlers), DCR public
  clients only, exact ChatGPT redirect URI, RFC 9207 issuer on authorization
  redirects, path-specific authorization/resource metadata and 401 challenge.
- Separate audience `https://rebeldia-core.ddns.net/amalia-events-oauth/mcp`.
  Only `events:ingest`/optional `offline_access` scopes; exact resource binding
  on authorization, code exchange and refresh. No client-credentials grant.
- A single-use owner activation code (not the upstream Bearer) is generated locally
  on the EC2. Consent is explicit and requires that code. Opaque access and
  refresh tokens are stored as SHA-256 fingerprints in a private persistent
  SQLite DB, client-bound, 60 min access, rotating refresh (30 day inactivity,
  90 day absolute grant), replay revokes grant, explicit revocation available.
  No tokens in URLs as access credentials, command arguments, source code, Git or logs.
  A short-lived OAuth authorization code is returned to the registered callback
  per protocol. No custom OAuth credentials are shared through The Bridge.
- Exactly `sources-peter` / `ingesta_eventos` / `recintos_publicos` /
  `preparar_admision` required from the upstream profile; no unbounded Firestore
  probe. Strict tool allowlist and profile checks (including unknown tools fail
  closed), no retire/delete, edit/restore, allocation or admin methods.
  `preparar_admision` and `admitir_candidato` use the upstream's unchanged
  quality, cost, geolocation, image rights, idempotency and duplicate controls.
  The gateway is not a second ingestion implementation.
- Existing upstream is stateless JSON-response Streamable HTTP (POST with
  initialize, ping, tools/list, tools/call, initialized notification). Unknown
  tools/methods, paginated lists, SSE responses and unexpected upstream profile
  fail closed. An authenticated GET/DELETE gets 405. If production does not
  exhibit this contract, stop and adapt staging rather than changing the old
  server. Do not remove any guard to make a connection test pass.

## Isolated verification

Node 24 (same major as Dockerfile), Python 3 standard library:

```bash
cd oauth-gateway
npm ci --ignore-scripts --no-audit --no-fund
npm test
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'test_*.py'
bash -n deploy-local.sh && bash -n rotate-activation.sh
npm audit --omit=dev
```

Tests use a loopback fake MCP with synthetic data/credentials only. They exercise
discovery, DCR, consent, valid/invalid PKCE, issuer, audience and scope,
one-time activation/code, refresh/revocation/replay/expiry, persistence,
real SDK Streamable HTTP client, unknown/wrong identity and overly broad tool
profile, and atomic registry planning. No live Firebase queries or writes.
Actual Docker build, TLS proxy route and real ChatGPT OAuth/agent availability
are deployment acceptance checks, not claimed by synthetic tests.

## Approval-dependent operator steps

Run on the AMALia EC2 only, in an interactive administrator SSH or Session
Manager session. Do not use a noninteractive SSM command output for the code
of activation. The operator must explicitly approve the exact reviewed commit.

1. Clone the approved source into a new root-owned directory and check out the
   approved immutable commit. Do not touch the running container or its checkout.
   Example (replace the placeholder with the approved commit full SHA):
   ```bash
   sudo -i
   SHA='<approved-40-character-commit>'
   git clone https://github.com/Jiroman1985/amalia-events-mcp.git "/opt/amalia-oauth-${SHA:0:12}"
   cd "/opt/amalia-oauth-${SHA:0:12}"
   git checkout --detach "$SHA"
   cd oauth-gateway
   bash deploy-local.sh --preflight
   ```
   Stop unless `PREFLIGHT_OK` confirms healthy existing MCP, quota active,
   authentication intact, and new port 3136 free. Find the existing HTTPS
   reverse proxy serving the hostname; use its actual configuration. The
   preflight only identifies active common proxy services. If the registry
   layout/profile has changed, don't guess or overwrite. Review the current
   production contract first.
2. After approval, in the same interactive session:
   ```bash
   bash deploy-local.sh --deploy-local "$SHA"
   ```
   It builds only the standalone container; creates protected local files; adds
   only the hashed `sources-peter` entry to the verified live reader registry
   (same atomic validation/lock pattern as previous ingestion profiles, no
   restart); starts a loopback-only gateway, leaves the original container
   running; checks original quota/health/auth and profile via tools/list and
   capacidades_ingesta. No catalogue read for duplicates and no test write.
   It displays the ONE-TIME activation code solely in the interactive terminal
   after `GATEWAY_LOCAL_OK`. Copy it straight into the OAuth consent page when
   instructed. Keep the upstream Bearer file private; never print it.
   If a command fails, **do not rerun or overwrite** existing files/identity.
   Resolve the explicit failure before changing the proxy.
3. Only when local profile/health verified, expose the three new HTTPS paths
   through the existing TLS virtual host. If and only if it is Nginx, add
   `nginx-location.conf.example` contents **inside the matching existing
   server block**, without replacing any pre-existing routes, then run
   `sudo nginx -t && sudo systemctl reload nginx`. For another proxy, apply
   equivalent exact-path routes to 127.0.0.1:3136 with no URI rewrite, disable
   access and debug logs for authorization/token/consent routes, preserve the
   request body and method, use >=11 MB image body limit, and test config before
   reload. Do not open a new public port. Avoid logging authorization codes,
   state, query strings, credentials, or request bodies.
4. Verify with *no token* through HTTPS:
   ```bash
   base=https://rebeldia-core.ddns.net
   curl -fsS "$base/amalia-events/health" |
     jq -e '.ok and .service=="amalia-events-mcp" and .cupoIngestaActivo==true'
   curl -fsS "$base/amalia-events-oauth/health"
   curl -fsS "$base/.well-known/oauth-protected-resource/amalia-events-oauth/mcp"
   curl -fsS "$base/.well-known/oauth-authorization-server/amalia-events-oauth"
   curl -sS -o /dev/null -D - "$base/amalia-events-oauth/mcp"
   ```
   The new resource must give 401 with its resource_metadata challenge.
   The original still gives 401 without its existing Bearer; all previous
   endpoints unchanged. The local profile check must be `sources-peter`, not
   the owner's credential. A `health` result confirms config/profile, not
   real ChatGPT access or catalogued events.
5. On ChatGPT Plugins, add the new custom MCP with URL
   `https://rebeldia-core.ddns.net/amalia-events-oauth/mcp` and OAuth / DCR,
   not no-auth. ChatGPT must identify as a public PKCE client. The advertised
   issuer-identification support expects the stable
   `https://chatgpt.com/connector_platform_oauth_redirect`. Verify the *exact*
   callback shown by ChatGPT; if it differs, do not accept a wildcard or
   disable auth: update the isolated gateway's exact callback configuration
   after review and test before starting consent. Use the private owner
   activation code in the displayed AMALia consent form, not the chat.
   Test in ChatGPT and then in Peter's actual Dot tools: `tools/list`,
   `capacidades_ingesta`, identity and zone, with no catalogue write or broad
   scan. Verify the tool is callable within the Dot (including a later wake
   without another login) and that expired access is renewed, plus revocation
   in synthetic/staging. Successful web consent alone is insufficient.
   Only then authorize first real assigned event through the existing quality,
   image/accredited source, zone, duplicate and receipt controls. Do not
   use a fictitious production event to test authorization.
6. If the activation code is lost/used, rerun `sudo bash rotate-activation.sh`
   in the interactive EC2 terminal to get another one-use code; do not rotate
   the upstream Bearer or other agents. New consent/exchange supersedes the
   previous authorization family. Tokens have a 90-day hard limit; plan
   reauthorization when it expires. To disconnect immediately revoke the
   relevant OAuth token/grant or stop only the sidecar (below).

## Rollback (requires operator authorization)

Remove ONLY the three new gateway proxy routes, validate and reload the proxy.
Stop the new container: `sudo docker stop amalia-events-oauth-gateway`.
If the fingerprint/provisioned identity was verified by the setup script,
`sudo python3 register-peter.py revoke /etc/amalia-events-oauth/secrets/upstream.token`
removes ONLY that exact source identity; no writes to the catalogue and no restart
of AMALia. Revoke active OAuth grant records in the gateway DB before re-enabling
(for an approved full disconnect, while the gateway is stopped):
```bash
sudo python3 - <<'PY'
import sqlite3
with sqlite3.connect('/etc/amalia-events-oauth/data/oauth.sqlite') as db:
    db.execute('UPDATE grants SET revoked=1 WHERE revoked=0')
PY
```
Preserve gateway files privately for an audit, do not restore a stale registry
snapshot over the current entries, do not touch existing MCP Docker containers.
Keep all failure/launch logs free of credentials. Verify original health,
quota flag and 401 again.
