import { spawnSync } from 'node:child_process'
import { suitesFor } from './suites.mjs'

const shard = process.argv.find(argument => argument.startsWith('--shard='))?.slice('--shard='.length)
for (const suite of suitesFor(shard)) {
  console.log(`\n=== ${suite} ===`)
  const result = spawnSync(process.execPath, [`e2e/${suite}.mjs`], { stdio: 'inherit', env: process.env })
  if (result.error) console.error(result.error)
  if (result.status !== 0) process.exitCode = 1
}
