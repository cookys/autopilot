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
      // Isolate every git config scope from the host: no system config, and
      // no stray GIT_CONFIG_* inherited from the caller. The positive install
      // adds GIT_CONFIG_GLOBAL=root/.gitconfig below (its fixture identity);
      // each negative fixture overrides it with its own file or /dev/null.
      GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_SYSTEM:'/dev/null',
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL:'http://127.0.0.1:'+server.address().port
    }
    const cfg = root+'/autopilot/lane-pipe.env'
    fs.writeFileSync(root+'/fleet', '#!/bin/sh\nexit 0\n', {mode:0o700})
    // Fixture identity: the positive install reads this file via
    // GIT_CONFIG_GLOBAL. The negatives below each point GIT_CONFIG_GLOBAL at
    // their own file (or /dev/null) and set HOME to an empty dir;
    // GIT_CONFIG_NOSYSTEM=1 in env keeps a system-provided identity from
    // masking the expected failure.
    fs.writeFileSync(root+'/.gitconfig','[user]\n\tname = Installer Fixture\n\temail = t@t\n')
    fs.mkdirSync(root+'/empty-home')
    const args = ['install.sh','--seat','host/seat','--repo',root,'--hetero-clone',root,
      '--worktree-root',root+'/work trees','--state-dir',root+'/state','--quota','2',
      '--endpoint','qwen_local','--model','fixture','--session','example']
    const install = () => execFile('bash',args,{env:{...env,GIT_CONFIG_GLOBAL:root+'/.gitconfig'}})
    // Negative control runner: the install must fail before any config is
    // written, and the message must name the two config commands to run.
    // Each call uses a fresh clone dir, so the config-absent assertion is real.
    const expectIdRefusal = async (label, gitconfig) => {
      const clone = root+'/neg-'+label
      fs.mkdirSync(clone)
      if (gitconfig !== null) fs.writeFileSync(root+'/neg-'+label+'.gitconfig', gitconfig)
      const negArgs = [...args]
      negArgs[negArgs.indexOf('--hetero-clone')+1] = clone
      const err = await execFile('bash',negArgs,{env:{...env,
        HOME:root+'/empty-home',
        GIT_CONFIG_GLOBAL: gitconfig===null ? '/dev/null' : root+'/neg-'+label+'.gitconfig'}})
        .then(()=>{throw new Error('install succeeded despite missing git identity ('+label+')')},e=>{
          assert.equal(e.code,1,'expected exit 1 ('+label+'), got '+(e.code||'?'))
          return e.stderr
        })
      assert.ok(err.includes('hetero clone 缺 git 身分'),label+': '+err)
      assert.ok(err.includes('git -C '+clone+' config user.name'),label+': '+err)
      assert.ok(err.includes('git -C '+clone+' config user.email'),label+': '+err)
      assert.ok(!fs.existsSync(cfg),'config written despite missing git identity ('+label+')')
    }
    // (a) no identity reachable at all
    await expectIdRefusal('both', null)
    // (b) git config returns 0 for an explicitly empty value, and a quoted
    // whitespace-only value (" ") passes a -n length test, yet Git rejects
    // both during dispatch commits. The name is refused empty, with quoted
    // whitespace, and the email is refused explicitly empty (valid name).
    await expectIdRefusal('empty-name', '[user]\n\tname =\n\temail = t@t\n')
    await expectIdRefusal('whitespace-name', '[user]\n\tname = " \\t "\n\temail = t@t\n')
    await expectIdRefusal('empty-email', '[user]\n\tname = Installer Fixture\n\temail =\n')
    // (c) per-key isolation: each fixture removes exactly one key, so deleting
    // either individual lookup turns its control red.
    await expectIdRefusal('name-only', '[user]\n\temail = t@t\n')
    await expectIdRefusal('email-only', '[user]\n\tname = Installer Fixture\n')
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
    await execFile('bash',['-euc','source common.sh; [[ "$WORKTREE_ROOT" == "$HOME/work trees" && "$LANE_TARGET" == 2 && "$SESSION" == example && "$SWEEP_INTERVAL_S" == 60 ]]'],{env})
    env.LANE_PIPE_CONFIG = root+'/custom.env'
    await install()
    assert.ok(fs.existsSync(env.LANE_PIPE_CONFIG))
    env.LANE_PIPE_CONFIG = cfg
    const unitDir = root+'/systemd/user'
    const servicePath = unitDir+'/refill-sweep.service'
    const timerPath = unitDir+'/refill-sweep.timer'
    const sweepAbs = path.resolve('../..','scripts/refill-sweep.sh')
    const installEnv = {...env, GIT_CONFIG_GLOBAL:root+'/.gitconfig'}
    const snapshotTree = dir => {
      if (!fs.existsSync(dir)) return []
      const out = []
      const walk = p => {
        for (const name of fs.readdirSync(p)) {
          const child = p+'/'+name
          const st = fs.statSync(child)
          out.push(child+':'+st.mtimeMs+':'+st.size)
          if (st.isDirectory()) walk(child)
        }
      }
      walk(dir)
      return out.sort()
    }
    const beforeDry = snapshotTree(root)
    const dry = await execFile('bash',[...args,'--dry-run'],{env:installEnv})
    assert.match(dry.stdout,/refill-sweep\.service/)
    assert.match(dry.stdout,/refill-sweep\.timer/)
    assert.match(dry.stdout,new RegExp('ExecStart=.*'+sweepAbs.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')))
    assert.deepEqual(snapshotTree(root), beforeDry, '--dry-run wrote files')
    assert.ok(!fs.existsSync(servicePath) && !fs.existsSync(timerPath), '--dry-run created unit files')
    const applied = await execFile('bash',[...args,'--apply'],{env:installEnv})
    assert.ok(fs.existsSync(servicePath) && fs.existsSync(timerPath), applied.stdout)
    const service = fs.readFileSync(servicePath,'utf8')
    const timer = fs.readFileSync(timerPath,'utf8')
    assert.match(service, new RegExp('^ExecStart=.*'+sweepAbs.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'m'))
    assert.ok(service.includes(sweepAbs), service)
    assert.match(timer, /^OnUnitActiveSec=60s$/m)
    assert.match(timer, /^OnActiveSec=/m)
    assert.match(timer, /^Persistent=true$/m)
    assert.match(timer, /^WantedBy=timers\.target$/m)
    const rerun = await execFile('bash',[...args,'--apply'],{env:installEnv})
    assert.match(rerun.stdout,/unchanged/)
    assert.doesNotMatch(rerun.stdout,/drift/)
    const mutated = service.replace('Type=oneshot','Type=oneshotX')
    assert.notEqual(mutated, service)
    fs.writeFileSync(servicePath, mutated)
    const drifted = await execFile('bash',[...args,'--apply'],{env:installEnv}).then(
      ()=>{throw new Error('install succeeded despite mutated unit')},
      e=>{
        assert.notEqual(e.code,0)
        assert.match(String(e.stdout)+String(e.stderr),/drift/)
        return e
      })
    assert.ok(drifted)
    fs.writeFileSync(servicePath, service)
    fs.writeFileSync(cfg, fs.readFileSync(cfg,'utf8').replace(/SWEEP_INTERVAL_S=.*/,'SWEEP_INTERVAL_S=90'))
    fs.unlinkSync(timerPath)
    fs.unlinkSync(servicePath)
    await execFile('bash',[...args,'--apply'],{env:installEnv})
    assert.match(fs.readFileSync(timerPath,'utf8'), /^OnUnitActiveSec=90s$/m)
    fs.writeFileSync(cfg, fs.readFileSync(cfg,'utf8').replace(/SWEEP_INTERVAL_S=.*/,'SWEEP_INTERVAL_S=60'))
    fs.unlinkSync(timerPath)
    fs.unlinkSync(servicePath)
    await execFile('bash',[...args,'--apply'],{env:installEnv})
    server.close()
    await assert.rejects(install(),e=>e.code===1 && e.stdout.includes('gateway failed'))
    console.log('PASS installer')
  } finally {
    server.close()
    fs.rmSync(root,{recursive:true,force:true})
  }
})
NODE
