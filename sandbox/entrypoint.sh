#!/bin/sh
set -e

SANDBOX_PORT="${PORT:-2000}"

# Apply kernel iptables network isolation rules for the sandbox UID pool (1001-1016).
# Uses a dedicated chain so unrelated container rules are not wiped.
apply_iptables_rules() {
  iptables -N COLLABCODE_OUT 2>/dev/null || iptables -F COLLABCODE_OUT
  iptables -D OUTPUT -j COLLABCODE_OUT 2>/dev/null || true
  iptables -I OUTPUT 1 -j COLLABCODE_OUT

  # Block sandbox UIDs from probing the sandbox control API itself on loopback
  iptables -A COLLABCODE_OUT -o lo -p tcp --dport "$SANDBOX_PORT" -m owner --uid-owner 1001-1016 -j DROP
  # Allow intra-container loopback for proxying user Express servers
  iptables -A COLLABCODE_OUT -o lo -m owner --uid-owner 1001-1016 -j ACCEPT
  # Drop all external egress from sandbox UIDs
  iptables -A COLLABCODE_OUT -m owner --uid-owner 1001-1016 -j DROP
}

if command -v iptables >/dev/null 2>&1; then
  echo "[Sandbox Init] Applying kernel network isolation for sandbox UID pool 1001-1016..."
  if apply_iptables_rules 2>/dev/null; then
    echo "[Sandbox Init] External egress and control port ${SANDBOX_PORT} blocked for UID pool 1001-1016."
  else
    echo "[Sandbox Init][SECURITY WARNING] Failed to apply iptables rules (missing NET_ADMIN capability?)." >&2
    if [ "${REQUIRE_IPTABLES:-false}" = "true" ]; then
      echo "[Sandbox Init] REQUIRE_IPTABLES=true; refusing to start without network isolation." >&2
      exit 1
    fi
  fi
fi

exec "$@"
