#!/usr/bin/env node
// Independently operated owner-only service, not part of the studio launcher.
// No default admin, no default signing key, no remotely callable bootstrap.
import { readFileSync, lstatSync, existsSync, realpathSync } from 'node:fs'
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { OwnerLicenseStore } from './store.mjs'
import { SecretVault } from './security.mjs'
import { OwnerLicensingService } from './service.mjs'
import { createOwnerControlServer } from './http.mjs'
import { localDockerReadbackFromEnvironment } from './maintenance-local-docker-readback.mjs'
import { detachedCoreTransportFromEnvironment } from './r4-detached-core-transport.mjs'

function requiredEnv(name) {
  const value = process.env[name]
  if (!value) throw new Error(`Required operator-supplied environment variable missing: ${name}`)
  return value
}

// A separately qualified local custodian may provide a sealed vault reference
// on a private inherited pipe. No new listener, raw key argument, or public
// credential route. This is available only to the detached serve composition.
// It is not an authorization to restore or start a daily deployment.
async function detachedVaultFromPipe() {
  if (stdin.isTTY || process.env.REHAB_OWNER_VAULT_KEY_B64 !== undefined)
    throw new Error('DETACHED_VAULT_PIPE_REQUIRED')
  let data=Buffer.alloc(0), doc
  const deadline=setTimeout(()=>stdin.destroy(new Error('DETACHED_VAULT_PIPE_TIMEOUT')),15000)
  try {
    for await (const chunk of stdin) {
      const b=Buffer.from(chunk)
      if(data.length+b.length>8192) {b.fill(0);throw new Error('DETACHED_VAULT_PIPE_LIMIT')}
      const old=data;data=Buffer.concat([old,b]);old.fill(0);b.fill(0)
      // Require exactly one complete newline-framed document. Do not wait
      // for EOF from a container's attached stdin.
      if(data.includes(10))break
    }
    if(data.indexOf(10)!==data.length-1 || !data.length)
      throw new Error('DETACHED_VAULT_PIPE_FORMAT')
    doc=JSON.parse(data.toString('utf8'))
    if(Object.keys(doc).sort().join('|')!=='context|expectedKid|passphrase|reference' ||
      !/^owner-[0-9a-f-]{36}$/.test(doc.expectedKid??'') ||
      !/^[a-f0-9]{32}$/.test(doc.context?.snapshot??''))
      throw new Error('DETACHED_VAULT_PIPE_SCOPE')
    const vault=SecretVault.restoreRecoveryReference(doc.reference,doc.passphrase,doc.context)
    return {vault,expectedKid:doc.expectedKid}
  } catch {
    throw new Error('DETACHED_VAULT_REFERENCE_REJECTED')
  } finally { clearTimeout(deadline);data.fill(0); if(doc)doc.passphrase='' }
}

async function setup(mode) {
  const file = resolve(requiredEnv('REHAB_OWNER_DB_PATH'))
  const coreTransport=detachedCoreTransportFromEnvironment()
  const pipe=process.env.REHAB_R41_DETACHED_VAULT_PIPE
  let vault,expectedKid
  if(pipe!==undefined){
    if(pipe!=='true'||mode!=='serve'||!coreTransport)
      throw new Error('DETACHED_VAULT_PIPE_SCOPE')
    ;({vault,expectedKid}=await detachedVaultFromPipe())
  } else {
    const encoded = requiredEnv('REHAB_OWNER_VAULT_KEY_B64')
    if (!/^[A-Za-z0-9_-]{43}$/.test(encoded))
      throw new Error('Vault key must be 32 cryptographically random bytes encoded as base64url')
    const key = Buffer.from(encoded, 'base64url')
    try {
      if (key.length !== 32 || key.toString('base64url') !== encoded)
        throw new Error('Invalid owner vault encryption key')
      vault=new SecretVault(key)
    } finally {key.fill(0)}
  }
  if(expectedKid){
    // No bootstrap or schema mutation before the original identity is
    // checked. Require a closed, exact detached database, not the daily path.
    if(file!=='/qa/owner-data/owner.sqlite'||realpathSync(file)!==file||
      !lstatSync(file).isFile()||['-wal','-shm','-journal'].some(s=>existsSync(file+s)))
      throw new Error('DETACHED_VAULT_DATABASE_SCOPE')
    const uri=pathToFileURL(file);uri.searchParams.set('immutable','1')
    const db=new DatabaseSync(uri.href,{readOnly:true})
    try{
      const key=db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
      const challenge=randomBytes(32)
      if(!db.prepare('SELECT 1 FROM owner_identity WHERE id=1').get()||
        !OwnerLicenseStore.prototype.verifyAuditChain.call({db})||key?.kid!==expectedKid||
        !verify(null,challenge,createPublicKey(key.public_pem),sign(null,challenge,
          createPrivateKey(vault.decrypt(key.private_encrypted,'issuer-key:'+key.kid)))))
        throw new Error('RESTORED_OWNER_IDENTITY_MISMATCH')
    }catch{throw new Error('RESTORED_OWNER_IDENTITY_MISMATCH')}finally{db.close()}
  }
  const store = new OwnerLicenseStore(file)
  try{
    const service=new OwnerLicensingService(store,vault,{coreTransport})
    return {store,service,expectedKid}
  }catch(e){store.close();throw e}
}

function readHidden(label) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error('Bootstrap requires an interactive local terminal; password must never be passed as CLI argument')
  }
  return new Promise((resolveInput, reject) => {
    let input = ''
    stdout.write(label)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const cleanup = () => {
      stdin.removeListener('data', onKey)
      stdin.setRawMode(false)
      stdin.pause()
      stdout.write('\n')
    }
    const onKey = chunk => {
      for (const char of chunk) {
        if (char === '\u0003') {
          cleanup()
          return reject(new Error('Bootstrap cancelled'))
        }
        if (char === '\r' || char === '\n') {
          cleanup()
          return resolveInput(input)
        }
        if (char === '\u007f' || char === '\b') {
          input = input.slice(0, -1)
        } else if (char >= ' ' && input.length < 256) {
          input += char
        }
      }
    }
    stdin.on('data', onKey)
  })
}

async function main() {
  const mode = process.argv[2]
  if (!['bootstrap', 'serve'].includes(mode) || process.argv.length !== 3) {
    throw new Error('Usage: node desktop/license-control/cli.mjs bootstrap|serve')
  }
  const { store, service, expectedKid } = await setup(mode)
  if (mode === 'bootstrap') {
    if (service.hasOwner) throw new Error('Owner already provisioned; refusing re-bootstrap')
    const username = requiredEnv('REHAB_OWNER_USERNAME')
    const password = await readHidden('设置 Owner 登录密码（至少8字符，隐藏）：')
    const again = await readHidden('再次输入 Owner 登录密码（隐藏）：')
    if (password !== again) throw new Error('Password confirmation did not match')
    const { mfaSecret } = await service.provisionOwner({
      username, password, nowMs: Date.now()
    })
    // This is the ONLY intentional exposure of the MFA enrollment secret.
    // The owner must immediately add it to a TOTP authenticator and store
    // recovery credentials securely. It is never printed during server mode.
    stdout.write('OWNER ACCOUNT CREATED. TOTP enrollment secret (SHOW ONCE):\n')
    stdout.write(mfaSecret + '\n')
    stdout.write('Provision the TOTP authenticator before starting the server.\n')
    store.close()
    return
  }
  if (!service.hasOwner) {
    store.close()
    throw new Error('Owner MFA is not provisioned; run bootstrap locally first')
  }
  const cert = readFileSync(requiredEnv('REHAB_OWNER_TLS_CERT'))
  const key = readFileSync(requiredEnv('REHAB_OWNER_TLS_KEY'))
  const port = Number(process.env.REHAB_OWNER_PORT ?? '9444')
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    store.close()
    throw new Error('Owner port must be in 1024..65535')
  }
  const server = createOwnerControlServer(service, {
    ...localDockerReadbackFromEnvironment(),
    tlsOptions: { cert, key, minVersion: 'TLSv1.2' },
    // Opt-in, even when a newer Owner service build is installed. Must be
    // enabled only for a supervised on-device recovery maintenance window.
    adminRecoveryEnabled: process.env.REHAB_CORE_ADMIN_RECOVERY_ENABLED === 'true',
    adminRecoveryUntilMs: Number(process.env.REHAB_CORE_ADMIN_RECOVERY_UNTIL_MS ?? 0),
    // Explicit HTTPS loopback default for the isolated same-origin L4 owner
    // console. Reverse-proxy deployments must set their own exact HTTPS origin.
    permittedBrowserOrigin: process.env.REHAB_OWNER_BROWSER_ORIGIN
      ?.split(',').map(origin => origin.trim()).filter(Boolean)
      .filter((origin, index, origins) => origins.indexOf(origin) === index)
      || `https://127.0.0.1:${port}`
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 15_000
  server.listen(port, '127.0.0.1', () => {
    stdout.write('Owner licensing TLS control service bound to loopback only; port=' + port + '\n')
    if(expectedKid)stdout.write(JSON.stringify({restoredOwnerReady:true,issuer:expectedKid})+'\n')
  })
  const shutdown = () => server.close(() => {
    store.close()
    process.exitCode = 0
  })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

main().catch(error => {
  // Never print stack traces, environment values, passphrases or private keys.
  process.stderr.write('Owner licensing startup failed: ' + error.message + '\n')
  process.exitCode = 1
})
