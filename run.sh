#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if (( $# > 1 )) || [[ "${1:-}" != '' && "${1:-}" != --local ]]; then
  printf 'Usage: %s [--local]\nStart with remote builds in ~/project; --local starts the editor only.\n' "$0" >&2
  exit 2
fi

# WSS is the default. Do not contact SSH while starting a WSS workspace.
export SPEC_EXECUTION_TRANSPORT="${SPEC_EXECUTION_TRANSPORT:-wss}"
if [[ "${1:-}" == --local ]]; then
  export SPEC_EXECUTION_DISABLED=1
  unset SPEC_SSH_TARGET SPEC_SSH_WORKSPACE SPEC_SSH_KEY SPEC_SSH_BINARY
  unset SPEC_WSS_URL SPEC_WSS_WORKSPACE SPEC_WSS_TOKEN_FILE SPEC_WSS_PYTHON
elif [[ "$SPEC_EXECUTION_TRANSPORT" == ssh ]]; then
  source "$root/scripts/ssh-config.bash"
  spec_configure_remote
  printf 'SSH workspace: %s:%s\n' "$SPEC_SSH_TARGET" "$SPEC_SSH_WORKSPACE"
elif [[ "$SPEC_EXECUTION_TRANSPORT" != wss ]]; then
  printf 'SPEC_EXECUTION_TRANSPORT must be wss or ssh\n' >&2
  exit 2
fi

cd -- "$root/backend"
export SPEC_WORKSPACE="${SPEC_WORKSPACE:-$root/workspace}"
export SPEC_UI_DIR="${SPEC_UI_DIR:-$root/frontend/dist}"

umask 077
mkdir -p -- "$SPEC_WORKSPACE"
mode="$(stat -Lc '%a' -- "$SPEC_WORKSPACE")"
if (( (8#$mode & 0022) != 0 )); then
  printf 'Workspace must not be writable by group/others: %s\n' "$SPEC_WORKSPACE" >&2
  printf 'Choose a private SPEC_WORKSPACE or explicitly make this directory private:\n  chmod go-w -- %q\n' "$SPEC_WORKSPACE" >&2
  exit 1
fi

"$root/build.sh"

exec cargo run --release --locked
