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
    // Fixture identity: HOME is the temp root, so the installer's global-config
    // lookup reads this file. The negative control below points HOME at an
    // empty dir and nulls GIT_CONFIG_GLOBAL, so no identity is reachable.
    fs.writeFileSync(root+'/.gitconfig','[user]\n\tname = Installer Fixture\n\temail = installer@example.invalid\n')
    fs.mkdirSync(root+'/empty-home')
    const args = ['install.sh','--seat','host/seat','--repo',root,'--hetero-clone',root,
      '--worktree-root',root+'/work trees','--state-dir',root+'/state','--quota','2',
      '--endpoint','qwen_local','--model','fixture','--session','example']
    const install = () => execFile('bash',args,{env})
    // Negative control: with no reachable git identity the install must fail
    // before any config is written, and the message must name the two config
    // commands to run. Runs before the positive install so the config-absent
    // assertion is real.
    fs.mkdirSync(root+'/no-clone')
    const noIdArgs = [...args]
    noIdArgs[noIdArgs.indexOf('--hetero-clone')+1] = root+'/no-clone'
    const noIdErr = await execFile('bash',noIdArgs,{env:{...env,HOME:root+'/empty-home',GIT_CONFIG_GLOBAL:'/dev/null'}})
      .then(()=>{throw new Error('install succeeded despite missing git identity')},e=>{
        assert.equal(e.code,1,'expected exit 1, got '+(e.code||'?'))
        return e.stderr
      })
    assert.ok(noIdErr.includes('hetero clone 缺 git 身分'),noIdErr)
    assert.ok(noIdErr.includes('git -C '+root+'/no-clone config user.name'),noIdErr)
    assert.ok(noIdErr.includes('git -C '+root+'/no-clone config user.email'),noIdErr)
    assert.ok(!fs.existsSync(cfg),'config written despite missing git identity')
    const {stdout} = await install()
    for (const key of ['git identity','dispatch-hetero.sh','fleet','node','git','gateway'])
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
