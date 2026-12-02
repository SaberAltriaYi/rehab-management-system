// Original Owner authentication bridge for the fixed local custodian.
// The live Owner alone verifies password/TOTP, advances its replay counter,
// applies lockout and writes login/logout audit events. The second process
// never constructs an OwnerLicenseStore against the live database, migrates
// it, reads the Keychain, or opens an enrollment envelope before fresh auth.
// Not a CLI/HTTP route or an installed production recovery provider.
import {request} from 'node:https'
import {checkServerIdentity} from 'node:tls'
import {X509Certificate,createPublicKey,createPrivateKey} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {constants} from 'node:fs'
import {open,lstat,realpath} from 'node:fs/promises'
import {join,dirname,basename} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {OwnerLicensingService} from './service.mjs'
import {OwnerLicenseStore} from './store.mjs'
import {openOriginalR4VaultReference} from './r4-original-enrollment-vault.mjs'
import {ProtectedAcceptanceLedger} from './r4-protected-acceptance.mjs'
import {backupPlanDigest} from './r4-backup-approval.mjs'

const PROJECT='rehab-r8-r4-clean-20261127'
const SOURCE='r8-r4-clean-20261127'
const check=(ok,code)=>{if(!ok)throw Error(code)}
const pin=s=>[s.dev,s.ino,s.mode,s.uid,s.nlink]
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
async function privateDir(p){
  const s=await lstat(p)
  check(s.isDirectory()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&(s.mode&0o077)===0,
    'R4_OWNER_CUSTODY_PRIVATE_DIRECTORY')
}
async function filePin(p){
  const s=await lstat(p)
  check(s.isFile()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&s.nlink===1&&(s.mode&0o022)===0,
    'R4_OWNER_CUSTODY_FILE')
  return s
}
async function readSmall(p,max,privateOnly=false){
  const s=await filePin(p)
  check(s.size>0&&s.size<=max&&(!privateOnly||(s.mode&0o077)===0),'R4_OWNER_CUSTODY_FILE_SCOPE')
  const f=await open(p,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const a=await f.stat()
    check(same(pin(a),pin(s))&&a.size===s.size&&a.mtimeMs===s.mtimeMs,'R4_OWNER_CUSTODY_FILE_CHANGED')
    const b=await f.readFile(),z=await f.stat()
    check(b.length===s.size&&same(pin(z),pin(s))&&z.size===s.size&&z.mtimeMs===s.mtimeMs,'R4_OWNER_CUSTODY_FILE_CHANGED')
    return b
  }finally{await f.close()}
}

// The fixed installed profile and the existing disposable reference fixture
// use the same native-authentication path. No configurable host, database
// filename, envelope filename or destination is accepted for installed R4.
export class OriginalOwnerAdmission {
  #runtime
  #protected
  #journal
  #port
  #ca
  #leaf
  #issuer
  #dbFile
  #dbPin
  #scope
  static async forInstalled({trustedIssuer,expectedLeafSha256}){
    const home=homedir(),c=new OriginalOwnerAdmission()
    c.#runtime=join(home,'my-project/rehab-runtime',SOURCE)
    c.#protected=join(home,'Library/Application Support/RehabSecureBackup',PROJECT)
    c.#journal=join(c.#protected,'r4-recovery-operations')
    c.#port=9444;c.#scope='installed-r4'
    return c.#initialize(trustedIssuer,expectedLeafSha256)
  }
  static async forFixture(root,{port,trustedIssuer,expectedLeafSha256}){
    await privateDir(root)
    check(dirname(root)===await realpath(tmpdir())&&/^r4-installer-reference-qa-[A-Za-z0-9]+$/.test(basename(root))&&
      Number.isInteger(port)&&port>1024&&port<65536&&port!==9444,'R4_OWNER_CUSTODY_FIXTURE_SCOPE')
    const c=new OriginalOwnerAdmission()
    c.#runtime=join(root,SOURCE);c.#protected=join(root,'protected',PROJECT)
    c.#journal=join(root,'operation-journal');c.#port=port;c.#scope='fixture'
    return c.#initialize(trustedIssuer,expectedLeafSha256)
  }
  async #initialize(issuer,leaf){
    for(const p of [this.#runtime,this.#protected,this.#journal,join(this.#runtime,'owner-data')])await privateDir(p)
    check(/^[a-f0-9]{64}$/.test(leaf??'')&&typeof issuer?.kid==='string'&&
      createPublicKey(issuer.publicKeyPem).asymmetricKeyType==='ed25519','R4_OWNER_CUSTODY_PUBLIC_PIN_REQUIRED')
    this.#issuer={kid:issuer.kid,publicKeyPem:issuer.publicKeyPem}
    this.#ca=await readSmall(join(this.#runtime,'tls/ca.crt'),65536)
    const ca=new X509Certificate(this.#ca),cert=new X509Certificate(await readSmall(join(this.#runtime,'tls/server.crt'),65536))
    this.#leaf=cert.fingerprint256.replaceAll(':','').toLowerCase()
    check(ca.ca&&ca.verify(ca.publicKey)&&cert.checkIssued(ca)&&cert.verify(ca.publicKey)&&
      cert.checkIP('127.0.0.1')&&this.#leaf===leaf,'R4_OWNER_CUSTODY_TLS_PIN')
    this.#dbFile=join(this.#runtime,'owner-data/owner.sqlite')
    const s=await filePin(this.#dbFile)
    check((s.mode&0o077)===0,'R4_OWNER_CUSTODY_DB_PRIVATE')
    this.#dbPin=pin(s)
    // This checks public identity only; no private reference is opened.
    const publicReply=await this.#call('/license/v1/issuers',null)
    check(Array.isArray(publicReply.issuers)&&publicReply.issuers.some(k=>k.kid===issuer.kid&&
      createPublicKey(k.publicKeyPem).equals(createPublicKey(issuer.publicKeyPem))),'R4_OWNER_CUSTODY_ISSUER_PIN')
    return this
  }
  #call(path,body,token){
    check(['/license/v1/issuers','/owner/v1/login','/owner/v1/logout'].includes(path),'R4_OWNER_CUSTODY_ROUTE')
    const bytes=body===null?null:Buffer.from(JSON.stringify(body))
    return new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:this.#port,path,method:bytes?'POST':'GET',
        ca:this.#ca,agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',
        signal:AbortSignal.timeout(10000),headers:{...(bytes?{'content-type':'application/json','content-length':bytes.length}:{}),
          ...(token?{authorization:'Bearer '+token}:{})},
        checkServerIdentity:(host,cert)=>{
          return checkServerIdentity(host,cert)||
            (cert.fingerprint256?.replaceAll(':','').toLowerCase()===this.#leaf?undefined:Error('R4_OWNER_CUSTODY_TLS_PIN'))
        }},res=>{
        let size=0;const chunks=[]
        res.on('data',b=>{size+=b.length;if(size>65536)req.destroy(Error('R4_OWNER_CUSTODY_RESPONSE_LIMIT'));else chunks.push(b)})
        res.on('error',()=>reject(Error('R4_OWNER_CUSTODY_RESPONSE_FAILED')))
        res.on('end',()=>{
          if(res.statusCode!==200){reject(Error('R4_OWNER_CUSTODY_HTTP_'+res.statusCode));return}
          try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}
          catch{reject(Error('R4_OWNER_CUSTODY_RESPONSE_FAILED'))}
        })
      })
      req.on('error',()=>reject(Error('R4_OWNER_CUSTODY_TRANSPORT_FAILED')))
      req.end(bytes??undefined,()=>bytes?.fill(0))
    })
  }
  // The original live service must authenticate first. Only then open the
  // original enrollment envelope inside the custodian and check the exact
  // issued session and active issuer in a read-only transaction. The ledger
  // stores only a purpose-bound signed acceptance; no secret or session.
  async authorize({plan,confirmation,planDigest,username,password,totp,recoveryPassphrase}){
    check(planDigest===backupPlanDigest(plan)&&confirmation===plan.action,'R4_OWNER_CUSTODY_CONFIRMATION')
    const ledger=new ProtectedAcceptanceLedger(this.#journal,{preparedPlan:plan,trustedIssuer:this.#issuer,readOnly:false})
    let db,vault,token
    const self=this
    const facade={
      get db(){return db},get vault(){return vault},
      requireOwner:OwnerLicensingService.prototype.requireOwner,
      requireStrongOwner:OwnerLicensingService.prototype.requireStrongOwner,
      async login(args){
        const reply=await self.#call('/owner/v1/login',{username:args.username,password:args.password,totp:args.totp})
        check(/^[A-Za-z0-9_-]{43}$/.test(reply.token??''),'R4_OWNER_CUSTODY_SESSION')
        token=reply.token
        try{
          check(same(pin(await filePin(self.#dbFile)),self.#dbPin),'R4_OWNER_CUSTODY_DB_CHANGED')
          db=new DatabaseSync(self.#dbFile,{readOnly:true})
          db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000;')
          // Keep the identity/session/active-signer reads on one snapshot.
          db.exec('BEGIN')
          check(facade.requireStrongOwner(token,Date.now())===args.username&&
            OwnerLicenseStore.prototype.verifyAuditChain.call({db}),'R4_OWNER_CUSTODY_SESSION_INVALID')
          const row=db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
          check(row?.kid===self.#issuer.kid&&createPublicKey(row.public_pem).equals(createPublicKey(self.#issuer.publicKeyPem)),
            'R4_OWNER_CUSTODY_ACTIVE_ISSUER_CHANGED')
          const bytes=await readSmall(join(self.#protected,'owner-vault-recovery.json'),4096,true)
          try{vault=openOriginalR4VaultReference(bytes,recoveryPassphrase)}finally{bytes.fill(0)}
          check(createPublicKey(createPrivateKey(vault.decrypt(row.private_encrypted,'issuer-key:'+row.kid))).equals(createPublicKey(row.public_pem)),
            'R4_OWNER_CUSTODY_VAULT_ISSUER_MISMATCH')
          return {token}
        }catch(e){await facade.logout(token);throw e}
      },
      async logout(t){
        if(db){db.close();db=null}vault=null
        if(token){await self.#call('/owner/v1/logout',{},t);token=null}
      }
    }
    try{
      const acceptance=await ledger.authorize({service:facade,operationId:plan.operationId,planDigest,confirmation,
        username,password,totp})
      // Only the already-authenticated in-process ledger retains its private
      // step-signing capability. Caller owns its close and fixed lifecycle.
      return {acceptance,ledger,scope:this.#scope}
    }catch(e){ledger.close();throw e}
    finally{if(db)db.close();vault=null;recoveryPassphrase='';password='';totp=''}
  }
}
