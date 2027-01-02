#!/usr/bin/env bash
# Verify that macOS .app bundles carry a valid code signature.
#
# Free default: ad-hoc signing ("-" in tauri.conf.json). It seals the bundle
# without an Apple certificate, but Gatekeeper still requires the user to allow
# the app once. Paid option: Developer ID + notarization, which removes the
# prompt. Either way, an unsigned bundle must fail here.
set -euo pipefail

if [[ $# -gt 0 && "$1" == "--" ]]; then
  shift
fi

if [[ $# -lt 1 ]]; then
  echo "usage: $0 [--] <path-to-UberMensch.app> [more.app ...]" >&2
  exit 2
fi

fail=0
for app in "$@"; do
  if [[ -z "$app" || "$app" == -* ]]; then
    echo "::error::Refusing invalid or option-like path: $app" >&2
    fail=1
    continue
  fi

  if [[ ! -d "$app" ]]; then
    echo "::error::Not a directory: $app" >&2
    fail=1
    continue
  fi

  echo "==> Verifying $app"

  if ! /usr/bin/codesign --verify --deep --strict --verbose=2 -- "$app" >&2; then
    echo "::error::Code signature verification failed for $app" >&2
    fail=1
    continue
  fi

  details="$(/usr/bin/codesign -dv --verbose=4 -- "$app" 2>&1 || true)"
  printf '%s\n' "$details" >&2

  if /usr/bin/grep -qF -- 'Signature=adhoc' <<<"$details"; then
    echo "    ad-hoc signature (free): bundle is sealed, but Gatekeeper still requires one manual allow."
  elif /usr/bin/grep -qF -- 'Authority=Developer ID' <<<"$details"; then
    echo "    Developer ID signature: signed; verify notarization/stapling separately."
  else
    echo "::error::$app has no usable code signature" >&2
    fail=1
  fi
done

exit "$fail"
