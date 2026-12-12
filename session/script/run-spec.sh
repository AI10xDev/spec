#!/usr/bin/env bash

set -euo pipefail

if [[ $# == 1 && $1 == --workflow-version ]]; then
  printf '%s\n' 'spec-workflow-v1'
  exit 0
fi

root_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
invocation_dir=$PWD

if (( $# != 1 )); then
  printf 'Usage: %s <spec-file>\n' "$0" >&2
  exit 1
fi

spec_file=$1

if [[ ! -f "$spec_file" ]]; then
  printf 'Spec file does not exist: %s\n' "$spec_file" >&2
  exit 1
fi

printf 'Using spec: %s\n' "$spec_file"

if [[ -n "${SPEC_SESSION_DIR:-}" ]]; then
  if [[ ${SPEC_BUILD_SUPERVISED:-} == 1 || -n ${SPEC_BUILD_STAGE:-} || -n ${SPEC_BUILD_HANDOFF_FILE:-} || -n ${SPEC_BUILD_RESULT_FILE:-} ]]; then
    printf '%s\n' 'Supervised spec build requires a saved snapshot, not a legacy editor inbox.' >&2
    exit 1
  fi
  # The inbox already contains the initial prompt; never also submit the spec file.
  exec setsid --wait bun "$root_dir/script/spec-session.ts" "$invocation_dir" "$SPEC_SESSION_DIR" </dev/null
fi

if [[ ${SPEC_BUILD_INVOCATION:-build} != repository-save ]]; then
  export SPEC_BUILD_SUPERVISED=1
  exec bun "$root_dir/script/spec-supervisor.ts" "$invocation_dir" "$spec_file" ${SPEC_BUILD_SESSION_ID:+"$SPEC_BUILD_SESSION_ID"}
fi

# Repository-save is a separate, explicitly authorized operation, not a build.
export SPEC_BUILD_SUPERVISED=0
spec=$(<"$spec_file")

cd -- "$root_dir"
opencode-source run --thinking --dir "$invocation_dir" --agent build "$spec"
