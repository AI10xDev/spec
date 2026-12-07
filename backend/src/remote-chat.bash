set -euo pipefail
readonly chat_workspace=$1 chat_helper=$2 chat_mode=$3
[[ $chat_mode == probe || $chat_mode == answer ]] || exit 125
builtin cd -- "$chat_workspace"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:${PATH:-/usr/local/bin:/usr/bin:/bin}"
# Match the build host's trusted environment, never its agent invocation or policy.
if [[ -f "$HOME/.bash_aliases" ]]; then
    source "$HOME/.bash_aliases" >/dev/null 2>&1 || exit 125
fi
builtin cd -- "$chat_workspace"
unset SPEC_BUILD_AUTO SPEC_BUILD_FOREGROUND SPEC_BUILD_SUPERVISED SPEC_BUILD_SESSION_ID
unset SPEC_BUILD_SESSION_FILE SPEC_BUILD_STAGE SPEC_BUILD_RESULT_FILE SPEC_BUILD_HANDOFF_FILE
unset SPEC_SESSION_DIR KIBI_SPEC_SESSION OPENCODE_SESSION_ID SPEC_EXECUTION_PROFILE
unset OPENCODE_PERMISSION_AUTO_ALLOW_ALWAYS OPENCODE_QUESTION_AUTO_RECOMMEND
exec python3 -I -B -c "$chat_helper" "$chat_mode"
