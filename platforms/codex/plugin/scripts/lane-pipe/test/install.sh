#!/usr/bin/env bash
# Offline installer regression using the real resolver and a loopback gateway.
set -eu
cd "$(dirname "$0")/.."
node <<'NODE'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const execFile = require('node:util').promisify(require('node:child_process').execFile)
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'installer-'))
const server = require('node:http').createServer((req,res) => {
  assert.equal(req.url, '/v1/models')
  res.end(JSON.stringify({data:[{id:'fixture'}]}))
})
server.listen(0, '127.0.0.1', async () => {
  try {
    const env = {
      HOME:root, XDG_CONFIG_HOME:root, PATH:root+':'+process.env.PATH,
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL:'http://127.0.0.1:'+server.address().port
    }
    const cfg = root+'/autopilot/lane-pipe.env'
    fs.writeFileSync(root+'/fleet', '#!/bin/sh\nexit 0\n', {mode:0o700})
    const args = ['install.sh','--seat','host/seat','--repo',root,'--hetero-clone',root,
      '--worktree-root',root+'/work trees','--state-dir',root+'/state','--quota','2',
      '--endpoint','qwen_local','--model','fixture','--session','example']
    const install = () => execFile('bash',args,{env})
    const {stdout} = await install()
    for (const key of ['dispatch-hetero.sh','fleet','node','git','gateway'])
      assert.ok(stdout.split('\n').includes(key+' ok'),stdout)
    const before = fs.statSync(cfg)
    const directory = fs.statSync(path.dirname(cfg))
    assert.ok(fs.existsSync(root+'/work trees') && fs.existsSync(root+'/state/runs'))
    assert.match((await install()).stdout,/unchanged/)
    assert.equal(fs.statSync(cfg).ino,before.ino)
    assert.equal(fs.statSync(cfg).mtimeMs,before.mtimeMs)
    assert.equal(fs.statSync(path.dirname(cfg)).mtimeMs,directory.mtimeMs)
    await execFile('bash',['-euc','source common.sh; [[ "$WORKTREE_ROOT" == "$HOME/work trees" && "$LANE_TARGET" == 2 && "$SESSION" == example ]]'],{env})
    env.LANE_PIPE_CONFIG = root+'/custom.env'
    await install()
    assert.ok(fs.existsSync(env.LANE_PIPE_CONFIG))
    server.close()
    await assert.rejects(install(),e=>e.code===1 && e.stdout.includes('gateway failed'))
    console.log('PASS installer')
  } finally {
    server.close()
    fs.rmSync(root,{recursive:true,force:true})
  }
})
NODE
