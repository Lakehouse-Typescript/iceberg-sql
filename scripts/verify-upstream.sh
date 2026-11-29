#!/usr/bin/env bash
set -euo pipefail

archive=$1
if [[ "${TARBALL_URL:-}" != https://* ||
      ! "${TARBALL_SHA256:-}" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo 'Set ICEBERG_TYPESCRIPT_TARBALL_URL to an HTTPS tarball URL and' >&2
  echo 'ICEBERG_TYPESCRIPT_TARBALL_SHA256 to its 64-digit SHA-256 digest.' >&2
  exit 1
fi

curl --proto '=https' --proto-redir '=https' --fail --location \
  --silent --show-error --retry 3 --output "$archive" -- "$TARBALL_URL"
printf '%s  %s\n' "${TARBALL_SHA256,,}" "$archive" | sha256sum --check >&2
printf '%s\n' "${TARBALL_SHA256,,}"
