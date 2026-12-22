#!/usr/bin/env bash
# Only an operator may generate another one-use consent code; never prints Bearer.
set +x
set -euo pipefail
umask 077
[[ "$EUID" == 0 && -t 0 && -t 1 ]] || { echo 'Solo sesión interactiva root.' >&2; exit 1; }
dir=/etc/amalia-events-oauth/secrets
[[ -d "$dir" && ! -L "$dir" && -f "$dir/activation.hash" && ! -L "$dir/activation.hash" ]] || { echo 'Instalación no verificada.' >&2; exit 1; }
code="$(openssl rand -hex 32)"
tmp="$(mktemp "$dir/.activation-XXXXXX")"
trap 'rm -f -- "$tmp"; unset code' EXIT
printf '%s' "$code" | sha256sum | cut -d ' ' -f1 > "$tmp"
chown 10001:10001 "$tmp"; chmod 0400 "$tmp"
mv -T -- "$tmp" "$dir/activation.hash"
printf 'Nuevo código de un solo uso (no pegar en chat ni en The Bridge):\n%s\n' "$code" >/dev/tty
