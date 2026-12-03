#!/bin/bash
# usage: cenv.sh <cwd> claude args...
cd "$1"; shift
exec env -u AUTOPILOT_SESSION_ID CLAUDE_CONFIG_DIR=/tmp/claude-<uid>/-home-<user>-projects-autopilot/74f6f85f-f806-4317-a6c7-5e4417df8093/scratchpad/spike-a/claude-config HOME=/tmp/claude-<uid>/-home-<user>-projects-autopilot/74f6f85f-f806-4317-a6c7-5e4417df8093/scratchpad/spike-a/home TMPDIR=/tmp/claude-<uid>/-home-<user>-projects-autopilot/74f6f85f-f806-4317-a6c7-5e4417df8093/scratchpad/spike-a/tmp "$@"
