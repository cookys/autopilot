#!/bin/bash
cd $HOME/projects/autopilot
. scripts/load-endpoints-env.sh; autopilot_load_endpoints_env >/dev/null 2>&1
bash scripts/dispatch-review.sh --runner anthropic-compatible --model GLM-5.2 --endpoint glm --effort high --timeout 20m --diff-file /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2b/r2.diff --spec-file /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2b/spec.md > /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2b/glm-r2.json 2> /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2b/glm-r2.err
echo "rc=$?" >> /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2b/glm-r2.err
