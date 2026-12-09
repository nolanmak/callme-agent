#!/usr/bin/env bash
# Regression test for .gitleaks.toml: real-looking phone numbers and Twilio values must be
# caught, and the fictional/placeholder values used in docs and fixtures must pass.
# Bad values are assembled at runtime so this file itself never contains one.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail=0

expect() { # expect <finds|clean> <name> <content>
  local want=$1 name=$2; mkdir -p "$work/$name"; printf '%s\n' "$3" > "$work/$name/f.toml"
  if gitleaks dir "$work/$name" --config "$root/.gitleaks.toml" --no-banner --exit-code 1 >/dev/null 2>&1
  then got=clean; else got=finds; fi
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: want $want, got $got"; fail=1; fi
}

hex16() { printf "$1%.0s" {1..16}; }
expect finds us-phone        "owner_phone = \"+1415$(echo 8675309)\""
expect finds intl-phone      "owner_phone = \"+44$(echo 7700)900$(echo 123)\""
expect finds account-sid     "sid = \"AC$(hex16 a1)\""
expect finds auth-token      "TWILIO_AUTH_TOKEN=$(hex16 b2)"
expect clean fictional-phone 'owner_phone = "+15555550123"'
expect clean placeholder-sid 'sid = "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"'
expect clean placeholder-tok 'TWILIO_AUTH_TOKEN=your_auth_token_here'
expect clean short-plus      'version = "+1234"'
exit $fail
