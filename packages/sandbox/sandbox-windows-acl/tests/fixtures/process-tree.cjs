// A confined process tree to kill: starts two console programs, ping directly and ping under cmd, then prints
// `PIDS=<parent>,<this>,<ping>,<cmd>` and stays alive until it is killed.
const { spawn } = require('node:child_process')

const ping = spawn('ping.exe', ['-n', '120', '127.0.0.1'], { stdio: 'ignore' })
const cmd = spawn('cmd.exe', ['/d', '/c', 'ping -n 120 127.0.0.1 >nul'], { stdio: 'ignore' })
process.stdout.write(`PIDS=${process.ppid},${process.pid},${ping.pid},${cmd.pid}\n`)
setInterval(() => {}, 1000)
