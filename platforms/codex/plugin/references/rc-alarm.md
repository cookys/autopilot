# RC alarm

`scripts/rc-alarm.js` tracks consecutive non-zero command exits per label, or per (`--label`, `--owner`) lane when an owner is supplied. A second and third failure send one notice each; later calls are blocked with exit 75 and a single blocked notice. Success clears the count and sends a recovery notice when the count had reached two. Fleet send failures only print warnings.

Use wrapping mode to run a command under the counter:

```bash
scripts/rc-alarm.js --label deploy-trigger --owner team/owner--claude -- command arg...
```

Use `--lead <address>` one or more times to override configured leads. Without any `--lead`, the `rc_alarm_lead` config list supplies them; `--owner` is added independently. No recipient is built in. State defaults to `$XDG_RUNTIME_DIR/autopilot/rc-alarm`, or `os.tmpdir()/autopilot-<uid>/rc-alarm`; `--state-dir` selects another directory.

With `--owner` the counter and blocked marker are scoped to that lane; without it they are keyed on the label alone. An owner address contains `/`, so the lane file is `<label>~<short-sha256-of-owner>.count` (`.blocked` likewise) — `~` is outside the label alphabet, so a plain label can never collide with a lane of the same name.

`--reset --label <label>` prints the prior count, clears the blocked marker and sets the count to zero. With `--owner` it resets only that lane; without it, it resets the plain counter and every owner lane of the label and prints the highest prior count among them. The blocked notice's reset hint carries `--owner <address>` when the call had an owner.

Callers that already ran the command use `record --label <label> --owner <address> --rc <exit-code> [--last-line <text>]` to update the same counter and send the same notices. `check --label <label> [--owner <address>]` returns 75 and prints the blocked warning when that lane is blocked, otherwise 0; pass the same `--owner` used to record, or an unblocked lane reads as clear.

`dispatch-hetero.sh` opts in with `AUTOPILOT_RC_ALARM_LABEL` and optionally `AUTOPILOT_RC_ALARM_OWNER`. A blocked label stops before engine work; the final dispatch result is recorded under that label. Only this final result path is counted as a failure; early precondition or boundary exits are not counted.
