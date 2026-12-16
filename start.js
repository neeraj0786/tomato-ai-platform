// Supervisor: each service runs as its own process and is restarted if it dies.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const keys = require('./services/keys');
const node = [process.execPath, '--disable-warning=ExperimentalWarning'];
if (!fs.existsSync(keys.file)) spawnSync(node[0], [node[1], 'services/bootstrap.js'], { stdio: 'inherit', env: process.env });
const svc = [['control', 4201], ['traces', 4203], ['agent', 4202], ['evals', 0], ['gateway', Number(process.env.PORT || 8080)]];
const run = ([n, port]) => {
  const p = spawn(node[0], [node[1], `services/${n}.js`], { stdio: 'inherit', env: { ...process.env, PORT: String(port) } });
  p.on('exit', (c) => { console.error(JSON.stringify({ level: 'error', service: 'supervisor', msg: `${n} exited ${c}, restarting` })); setTimeout(() => run([n, port]), 1000); });
};
svc.forEach(run);
