#!/usr/bin/env bash
# cand-sandbox.sh --run-dir <dir> [--ro <dir>]... [--bind <dest-dir>] -- <argv...>
#
# Runs candidate-controlled code inside a sandbox. <dir> arguments are bind
# mounts: --ro makes the candidate tree read-only so the candidate cannot
# rewrite its own validation inputs, plain mounts stay writable for scratch
# space (state dir, build outputs). --bind names a writable directory inside
# the candidate tree (an npm prefix's node_modules, a gate's output dir) so
# the candidate's outputs land there while its sources stay read-only. The
# command runs with HOME pointed at a fresh directory under the run dir.
# Isolation is the default: bwrap when it works on this host, otherwise a
# fail-closed refusal (rc 97). CANDIDATE_SANDBOX=0 is an explicit operator
# opt-out for hosts where no sandbox can run, and is echoed in the run dir so
# the exposure is logged.
set -eu
run_dir=
ro=()
bind=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --run-dir) [[ $# -ge 2 && -n $2 ]] || exit 2; run_dir=$2; shift 2 ;;
    --ro) [[ $# -ge 2 && -n $2 ]] || exit 2; ro+=("$2"); shift 2 ;;
    --bind) [[ $# -ge 2 && -n $2 ]] || exit 2; bind+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) exit 2 ;;
  esac
done
(( $# > 0 )) || exit 2
[[ -n $run_dir ]] || exit 2
mkdir -p "$run_dir" || exit 2
home=$run_dir/home
mkdir -p "$home"
cd "$run_dir"
# Trusted lane config is read for the CANDIDATE_SANDBOX operator opt-out only.
source "$(dirname "$0")/common.sh"
bwrap_works() { timeout 20 bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid --die-with-parent -- true >/dev/null 2>&1; }
if [[ ${CANDIDATE_SANDBOX:-1} != 1 ]]; then
  echo "cand-sandbox: CANDIDATE_SANDBOX=0 -- candidate code ran WITHOUT a sandbox" >> "$run_dir/sandbox.log"
  exec env -u HOME HOME="$home" "$@"
fi
if bwrap_works; then
  args=(timeout --kill-after=30 7200 bwrap --ro-bind / / --dev /dev --proc /proc
        --tmpfs /dev/shm --unshare-pid --die-with-parent)
  for dir in "${ro[@]}"; do args+=(--ro-bind "$dir" "$dir"); done
  # Writable outputs inside a read-only candidate tree bind AFTER the --ro
  # mount of the same path, so bwrap layers them on top.
  for dir in "${bind[@]}"; do
    mkdir -p "$dir"
    args+=(--bind "$dir" "$dir")
  done
  args+=(--bind "$run_dir" "$run_dir")
  exec "${args[@]}" --chdir "$run_dir" env HOME="$home" "$@"
fi
echo "cand-sandbox: bwrap cannot run on this host; refusing candidate code (set CANDIDATE_SANDBOX=0 to opt out)" >&2
exit 97