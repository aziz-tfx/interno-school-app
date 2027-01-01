# Общее для install.sh, operator.sh, update.sh и check.sh.

PBX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$PBX_DIR/.env"

step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m⚠ %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m✖ %s\033[0m\n' "$*"; exit 1; }
ask()  { local a; read -rp "$1" a </dev/tty; printf '%s' "$a" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }

# .env is read and written only here: values are in single quotes, so docker
# compose takes them as they are, and nothing in them is ever run
env_get() { sed -n "s/^$1='\(.*\)'\$/\1/p" "$ENV_FILE" 2>/dev/null | tail -1; }
env_ok() { case "$2" in *"'"*|*$'\n'*) die "В значении $1 не должно быть апострофа. Ничего не изменено: попросите оператора другой пароль" ;; esac; }
env_set() {
  local key=$1 value=$2 aside
  env_ok "$key" "$value"
  aside=$(mktemp "$ENV_FILE.XXXX"); chmod 600 "$aside"
  grep -v "^$key=" "$ENV_FILE" 2>/dev/null > "$aside" || true
  printf "%s='%s'\n" "$key" "$value" >> "$aside"
  mv "$aside" "$ENV_FILE"
}
compose() { (cd "$PBX_DIR" && export CADDY_HASH="$(sha256sum caddy/Caddyfile | cut -c1-12)" && docker compose "$@"); }

is_ip() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }
is_host() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; }

# calls going on now; 0 when Asterisk isn't running
calls_now() { compose exec -T asterisk asterisk -rx 'core show channels count' 2>/dev/null | sed -n 's/^\([0-9]*\) active call.*/\1/p' | head -1 | grep . || echo 0; }

# The SIP port is open to the operator only
firewall_operator() {
  local n ip
  while n=$(ufw status numbered | sed -n 's/^\[ *\([0-9]*\)\].*# pbx-operator.*/\1/p' | tail -1) && [ -n "$n" ]; do ufw --force delete "$n" >/dev/null; done
  for ip in $(env_get TRUNK_IPS | tr ',' ' '); do ufw allow proto udp from "$ip" to any port 5060 comment pbx-operator >/dev/null; done
}
