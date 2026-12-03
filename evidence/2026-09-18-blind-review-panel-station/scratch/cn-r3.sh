#!/bin/bash
cd $HOME/projects/autopilot
bash scripts/dispatch-review.sh --runner claude-native --model claude-fable-5-1 --effort high --timeout 15m --diff-file /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2c/r3.diff --spec-file /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2c/spec-r3.md > /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2c/cn-r3.json 2> /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2c/cn-r3.err
echo "rc=$?" >> /tmp/claude-<uid>/-home-<user>-projects-autopilot/71623dad-e5ab-461f-bfec-7f0243acc899/scratchpad/c2c/cn-r3.err
