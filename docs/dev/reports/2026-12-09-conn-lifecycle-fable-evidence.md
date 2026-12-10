# New evidence from the parent (do not commit this file)

Recorded on the live ctl courier at 236883a1, 09:3xZ. A CLI `fleet task accept` was refused at hello with this exact message:

    courier hello failed: too_many_connections "this courier already has 512 plugin connections open"

So the limit hit is the 512 PLUGIN cap, not the 448 script cap. Two explanations fit, and you need to find out which (or both) is true:
- the CLI hello is being counted as a plugin connection;
- the leaking class is plugin connections, not script connections.

The existing MCP plugin connections on that seat still work. Six minutes after start, ss -xp counted 410 unix connections. The journal shows a run of "wake was refused (attempt 19~30)".

Include this in your repro scope and your root-cause proof.
