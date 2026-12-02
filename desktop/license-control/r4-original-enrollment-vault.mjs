// Original R4 owner-enroll.mjs encrypted vault-reference format adapter.
// No Keychain or filesystem access, no plaintext key export, no new identity.
// A fixed local custodian must supply the original protected envelope and
// the operator-held passphrase. Opening an envelope is NOT authorization.
import {createDecipheriv,scryptSync} from 'node:crypto'
import {SecretVault} from './security.mjs'

const SCHEMA='rehab-r8-owner-recovery/1'
const FIELDS=['schema','kdf','cipher','salt','nonce','tag','ciphertext']
function check(ok,code){if(!ok)throw Error(code)}
function exactBase64(v,length){
  check(typeof v==='string'&&v.length<=128,'R4_ENROLLMENT_REFERENCE_FORMAT')
  const b=Buffer.from(v,'base64')
  check(b.length===length&&b.toString('base64')===v,'R4_ENROLLMENT_REFERENCE_FORMAT')
  return b
}

// The original enrollment encrypted precisely 43 ASCII base64url bytes
// from the existing installation-specific vault. Do not accept the separate
// full database recovery envelope, alternate KDF, or arbitrary ciphertext.
export function openOriginalR4VaultReference(bytes,passphrase){
  check(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=4096,
    'R4_ENROLLMENT_REFERENCE_FORMAT')
  check(typeof passphrase==='string'&&passphrase.length>=16&&passphrase.length<=256,
    'R4_ENROLLMENT_PASSPHRASE_REQUIRED')
  let doc
  try{doc=JSON.parse(bytes.toString('utf8'))}catch{throw Error('R4_ENROLLMENT_REFERENCE_FORMAT')}
  check(doc&&Object.keys(doc).length===FIELDS.length&&FIELDS.every(k=>Object.hasOwn(doc,k))&&
    doc.schema===SCHEMA&&doc.kdf==='scrypt-N65536-r8-p1'&&doc.cipher==='AES-256-GCM',
    'R4_ENROLLMENT_REFERENCE_FORMAT')
  const salt=exactBase64(doc.salt,16),nonce=exactBase64(doc.nonce,12),
    tag=exactBase64(doc.tag,16),ciphertext=exactBase64(doc.ciphertext,43)
  const key=scryptSync(passphrase,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024})
  let first,tail,plain,decoded
  try{
    const c=createDecipheriv('aes-256-gcm',key,nonce)
    c.setAAD(Buffer.from(SCHEMA));c.setAuthTag(tag)
    try{first=c.update(ciphertext);tail=c.final()}
    catch{throw Error('R4_ENROLLMENT_REFERENCE_AUTHENTICATION_FAILED')}
    plain=Buffer.concat([first,tail])
    const encoded=plain.toString('ascii')
    check(plain.length===43&&plain.equals(Buffer.from(encoded,'ascii'))&&/^[A-Za-z0-9_-]{43}$/.test(encoded),
      'R4_ENROLLMENT_VAULT_FORMAT')
    decoded=Buffer.from(encoded,'base64url')
    check(decoded.length===32&&decoded.toString('base64url')===encoded,'R4_ENROLLMENT_VAULT_FORMAT')
    return new SecretVault(decoded)
  }finally{
    key.fill(0);first?.fill(0);tail?.fill(0);plain?.fill(0);decoded?.fill(0)
  }
}
