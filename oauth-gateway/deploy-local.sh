#!/usr/bin/env bash
# Execute ONLY on the AMALia EC2 from the exact approved Git commit.
# No production proxy changes are made here. No Firestore mutations.
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
name=amalia-events-oauth-gateway
root=/etc/amalia-events-oauth
port=3136
upstream=http://127.0.0.1:3120
public=https://rebeldia-core.ddns.net/amalia-events-oauth
mode="${1:-}"
fail(){ printf 'NO_CONFIRMADO: %s\n' "$1" >&2; exit 1; }
health_old(){
  curl -fsS --noproxy '*' --max-time 8 "$upstream/health" |
    jq -e '.ok==true and .service=="amalia-events-mcp" and .cupoIngestaActivo==true' >/dev/null ||
    fail 'salud_o_cupo_del_mcp_original'
  [[ "$(curl -sS --noproxy '*' --max-time 8 -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "$upstream/mcp")" == 401 ]] ||
    fail 'autenticacion_del_mcp_original'
}
[[ "$mode" == --preflight || "$mode" == --deploy-local ]] || fail 'uso: --preflight | --deploy-local COMMIT_APROBADO'
[[ "$EUID" == 0 ]] || fail 'ejecutar_con_sudo_en_EC2'
for c in docker curl jq python3 git ss openssl; do command -v "$c" >/dev/null || fail "falta_$c"; done
[[ "$(docker inspect --format '{{.State.Running}}' amalia-events-mcp 2>/dev/null)" == true ]] || fail 'contenedor_original_no_activo'
health_old
listeners="$(ss -H -ltn "sport = :$port")" || fail 'no_se_pudo_comprobar_puerto'
[[ -z "$listeners" ]] || fail 'puerto_gateway_ocupado'
if docker container inspect "$name" >/dev/null 2>&1; then fail 'gateway_ya_existe_no_sustituir'; fi
[[ ! -e "$root" ]] || fail 'directorio_oauth_ya_existe_no_sobrescribir'
python3 register-peter.py preflight
# Report proxy type, never configuration or secrets. Operator must inspect actual TLS routing.
for svc in nginx caddy traefik apache2; do
  if command -v systemctl >/dev/null && systemctl is-active --quiet "$svc"; then printf 'PROXY_ACTIVO=%s\n' "$svc"; fi
done
if [[ "$mode" == --preflight ]]; then
  printf 'PREFLIGHT_OK; MCP_ORIGINAL_SALUD_Y_CUPO_OK; PUERTO_%s_LIBRE; SIN_CAMBIOS\n' "$port"
  exit 0
fi
approved="${2:-}"
[[ "$approved" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$approved" ]] || fail 'commit_aprobado_no_coincide'
[[ -z "$(git status --porcelain --untracked-files=normal)" ]] || fail 'checkout_no_limpio'
[[ -t 0 && -t 1 ]] || fail 'se_requiere_sesion_interactiva_para_el_codigo_de_un_solo_uso'
# Build only the new sidecar; no rebuild of amalia-events-mcp.
image="amalia-events-oauth-gateway:$approved"
docker build --pull --tag "$image" .
install -d -m 0700 "$root"
install -d -m 0700 -o 10001 -g 10001 "$root/secrets" "$root/data"
openssl rand -hex 32 > "$root/secrets/upstream.token"
chmod 0400 "$root/secrets/upstream.token"; chown 10001:10001 "$root/secrets/upstream.token"
activation="$(openssl rand -hex 32)"
printf '%s' "$activation" | sha256sum | cut -d ' ' -f1 > "$root/secrets/activation.hash"
chmod 0400 "$root/secrets/activation.hash"; chown 10001:10001 "$root/secrets/activation.hash"
trap 'unset activation; if [[ ${ready:-0} != 1 ]]; then printf "PREPARACION_NO_CONFIRMADA; conservar archivos privados y comprobar estado antes de reintentar. La identidad puede quedar registrada; el MCP original no se sustituye ni reinicia.\n" >&2; fi' EXIT
python3 register-peter.py add "$root/secrets/upstream.token"
docker run -d --name "$name" --restart unless-stopped --network host --user 10001:10001 \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m --cap-drop ALL --security-opt no-new-privileges \
  --memory 256m --cpus .5 --pids-limit 128 \
  --log-opt max-size=5m --log-opt max-file=2 \
  -e "PORT=$port" -e "OAUTH_ISSUER=$public" -e "OAUTH_RESOURCE=$public/mcp" \
  -e OAUTH_REDIRECT_URI=https://chatgpt.com/connector_platform_oauth_redirect \
  -e "OAUTH_UPSTREAM=$upstream/mcp" -e OAUTH_UPSTREAM_TOKEN_FILE=/secrets/upstream.token \
  -e OAUTH_ACTIVATION_HASH_FILE=/secrets/activation.hash -e OAUTH_DB=/data/oauth.sqlite \
  -v "$root/secrets:/secrets:ro" -v "$root/data:/data:rw" "$image" >/dev/null
ok=0
for n in {1..20}; do
  if curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:$port/amalia-events-oauth/health" |
    jq -e '.ok==true and .profile=="ingesta_eventos"' >/dev/null; then ok=1;break;fi
  sleep 2
done
[[ "$ok" == 1 ]] || fail 'perfil_sources_peter_no_confirmado_gateway_no_publicar'
[[ "$(curl -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/amalia-events-oauth/mcp")" == 401 ]] ||
  fail 'gateway_no_exige_autenticacion'
health_old
ready=1
printf 'GATEWAY_LOCAL_OK; PERFIL_SOURCES_PETER_VERIFICADO; MCP_ORIGINAL_INTACTO; SIN_ESCRITURAS_DE_CATALOGO\n'
# Only the one-use consent code is revealed, ONLY directly to the interactive owner terminal.
printf '\nCódigo de activación OAuth de un solo uso (no pegar en chat ni en The Bridge):\n%s\n\n' "$activation" >/dev/tty
unset activation
printf 'FALTA_RUTA_HTTPS: revisar proxy y aplicar snippet separado solo tras pruebas.\n'
