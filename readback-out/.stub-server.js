"use strict";
const http = require("http"), fs = require("fs");
const [seqFile, portFile, reqFile] = process.argv.slice(2);
const sequence = JSON.parse(fs.readFileSync(seqFile, "utf8"));
let i = 0;
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    fs.appendFileSync(reqFile, JSON.stringify({
      url: req.url, lane: req.headers["x-lane"] || null, model: parsed && parsed.model,
      max_tokens: parsed && parsed.max_tokens, hasTools: !!(parsed && parsed.tools),
    }) + "\n");
    const text = i < sequence.length ? sequence[i] : "";
    i += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "stub-message", type: "message", role: "assistant", model: parsed && parsed.model,
      content: [{ type: "text", text }], stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
});
srv.listen(0, "127.0.0.1", () => { fs.writeFileSync(portFile, String(srv.address().port)); });
