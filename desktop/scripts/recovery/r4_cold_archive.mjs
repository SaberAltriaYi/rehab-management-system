// Streaming encrypted archive for a quiesced, explicitly admitted source.
// This module deliberately does not acquire credentials, stop production
// services, copy authority keys or decide that a recovery point is usable.
// The owner-held passphrase convention is the R4 enrollment scrypt/AES-GCM
// convention (new binary framing for large volume and image streams).
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync
} from 'node:crypto'
import {
  createReadStream, createWriteStream, constants
} from 'node:fs'
import {
  lstat, mkdir, open, readdir, realpath, rename, rm, stat
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Writable } from 'node:stream'

const MAGIC = Buffer.from('R4COLD02')
const SCHEMA = 'rehab.r4.cold-archive/2'
const NAME = /^[a-z][a-z0-9-]{2,63}$/
const ID = /^[A-Za-z0-9_-]{12,96}$/
const HEX = /^[a-f0-9]{64}$/
const HEADER = MAGIC.length + 16 + 12
const TAG = 16
const MAX_MANIFEST = 128 * 1024

function requireThat(value, code) {
  if (!value) throw new Error(code)
}

function passwordKey(passphrase, salt) {
  requireThat(typeof passphrase === 'string' && passphrase.length >= 16 && passphrase.length <= 256,
    'OPERATOR_RECOVERY_PASSPHRASE_REQUIRED')
  return scryptSync(passphrase, salt, 32, {N:65536,r:8,p:1,maxmem:128*1024*1024})
}

function aad(snapshot, name) {
  requireThat(ID.test(snapshot) && NAME.test(name), 'INVALID_ARCHIVE_IDENTITY')
  return Buffer.from(JSON.stringify([SCHEMA, snapshot, name]), 'utf8')
}

async function plainRegular(file) {
  const s = await lstat(file)
  requireThat(s.isFile() && !s.isSymbolicLink() && (await realpath(file)) === file,
    'ARCHIVE_FILE_NOT_REGULAR')
  requireThat((s.mode & 0o077) === 0 && s.uid === process.getuid(), 'ARCHIVE_FILE_NOT_PRIVATE')
  return s
}

async function privateDir(path) {
  requireThat(isAbsolute(path) && (await realpath(path)) === path, 'ARCHIVE_DIRECTORY_NOT_CANONICAL')
  const s = await lstat(path)
  requireThat(s.isDirectory() && (s.mode & 0o077) === 0 && s.uid === process.getuid(),
    'ARCHIVE_DIRECTORY_NOT_PRIVATE')
}

async function syncPath(file) {
  const f = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try { await f.sync() } finally { await f.close() }
}

async function hashFile(file) {
  const s = await plainRegular(file)
  const hash = createHash('sha256')
  let bytes = 0
  for await (const part of createReadStream(file)) {
    bytes += part.length
    hash.update(part)
  }
  requireThat(bytes === s.size, 'ARCHIVE_FILE_CHANGED')
  return {bytes, sha256:hash.digest('hex')}
}

async function seal(file, input, passphrase, snapshot, name) {
  const salt = randomBytes(16), nonce = randomBytes(12)
  const key = passwordKey(passphrase, salt)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad(snapshot, name))
    const header = Buffer.concat([MAGIC, salt, nonce])
    const f = await open(file, 'wx', 0o600)
    try { await f.writeFile(header) } finally { await f.close() }
    await pipeline(input, cipher, createWriteStream(file, {flags:'a',mode:0o600}))
    const tail = await open(file, 'a')
    try { await tail.writeFile(cipher.getAuthTag()); await tail.sync() } finally { await tail.close() }
    const result = await hashFile(file)
    requireThat(result.bytes > HEADER + TAG, 'EMPTY_ARCHIVE_SECTION')
    // Verify the whole authenticated ciphertext without exposing plaintext.
    await unseal(file, passphrase, snapshot, name, new Writable({write(_b,_e,cb){cb()}}))
    return result
  } finally { key.fill(0) }
}

async function unseal(file, passphrase, snapshot, name, sink) {
  const s = await plainRegular(file)
  requireThat(s.size > HEADER + TAG, 'ARCHIVE_TRUNCATED')
  const head = Buffer.alloc(HEADER), tag = Buffer.alloc(TAG)
  const f = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    requireThat((await f.read(head,0,HEADER,0)).bytesRead === HEADER &&
      (await f.read(tag,0,TAG,s.size-TAG)).bytesRead === TAG, 'ARCHIVE_TRUNCATED')
  } finally { await f.close() }
  requireThat(head.subarray(0,MAGIC.length).equals(MAGIC), 'ARCHIVE_FORMAT')
  const key = passwordKey(passphrase, head.subarray(MAGIC.length,MAGIC.length+16))
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length+16))
    decipher.setAAD(aad(snapshot,name))
    decipher.setAuthTag(tag)
    await pipeline(createReadStream(file,{start:HEADER,end:s.size-TAG-1}), decipher, sink)
  } finally { key.fill(0) }
}

function validateNames(names) {
  requireThat(Array.isArray(names) && names.length > 0 && names.length <= 30 &&
    names.every(n=>NAME.test(n)&&n!=='manifest') && new Set(names).size===names.length,
    'ARCHIVE_SECTION_SET_INVALID')
}

// A source adapter must supply a real source pin and a readback after every
// section. This is not an authentication or quiescence substitute; the
// production capture adapter is responsible for the authorized cold barrier.
export async function captureColdArchive({destination,snapshot,passphrase,source,requiredSections}) {
  validateNames(requiredSections)
  requireThat(ID.test(snapshot) && basename(destination)===snapshot, 'ARCHIVE_DESTINATION_IDENTITY')
  await privateDir(dirname(destination))
  const stage = join(dirname(destination), '.'+snapshot+'.partial-'+randomBytes(8).toString('hex'))
  await mkdir(stage,{mode:0o700})
  let committed = false
  try {
    // Never replace an existing recovery point, including a symlink.
    try { await lstat(destination); throw new Error('ARCHIVE_DESTINATION_EXISTS') }
    catch(e){if(e.code!=='ENOENT')throw e}
    const first = await source.readPinnedColdState()
    requireThat(first && HEX.test(first.digest), 'COLD_SOURCE_PIN_MISSING')
    const sections = {}
    for (const name of requiredSections) {
      const before = await source.readPinnedColdState()
      requireThat(before.digest===first.digest, 'COLD_SOURCE_CHANGED')
      const opened = await source.openSection(name)
      requireThat(opened && opened.stream && typeof opened.finish==='function' &&
        typeof opened.cancel==='function', 'ARCHIVE_SOURCE_STREAM_INVALID')
      try {
        sections[name]=await seal(join(stage,name+'.gcm'),opened.stream,passphrase,snapshot,name)
        await opened.finish()
      } catch(e) {
        await opened.cancel()
        throw e
      }
      requireThat((await source.readPinnedColdState()).digest===first.digest, 'COLD_SOURCE_CHANGED')
    }
    const manifest={schema:SCHEMA,snapshot,sourceDigest:first.digest,
      createdAt:new Date().toISOString(),sections,
      // Full application recovery is a distinct, independently authenticated
      // gate. An archive cannot declare itself to be a usable recovery point.
      recoveryVerified:false,scope:'encrypted data capture, pending independent recovery'}
    await seal(join(stage,'manifest.gcm'),Readable.from([Buffer.from(JSON.stringify(manifest))]),
      passphrase,snapshot,'manifest')
    await verifyColdArchive({directory:stage,snapshot,passphrase,requiredSections})
    requireThat((await source.readPinnedColdState()).digest===first.digest, 'COLD_SOURCE_CHANGED')
    await syncPath(stage)
    // Reserve the final directory atomically. A failure cannot overwrite a
    // prior archive. The encrypted manifest is moved LAST, so interruption
    // during publication never creates a verifiable complete archive.
    await mkdir(destination,{mode:0o700})
    for(const name of requiredSections) await rename(join(stage,name+'.gcm'),join(destination,name+'.gcm'))
    await rename(join(stage,'manifest.gcm'),join(destination,'manifest.gcm'))
    await syncPath(destination)
    await syncPath(dirname(destination))
    committed=true
    return {snapshot,sections:Object.keys(sections).length,archiveVerified:true,recoveryVerified:false}
  } finally {
    await rm(stage,{recursive:true,force:true})
    // On interruption during final publication, leave the incomplete final
    // directory as evidence; it cannot pass verifyColdArchive.
    if (!committed) { /* never remove an existing destination */ }
  }
}

export async function verifyColdArchive({directory,snapshot,passphrase,requiredSections}) {
  await privateDir(directory)
  validateNames(requiredSections)
  const expected=[...requiredSections.map(n=>n+'.gcm'),'manifest.gcm'].sort()
  requireThat(JSON.stringify((await readdir(directory)).sort())===JSON.stringify(expected),
    'ARCHIVE_INCOMPLETE_OR_EXTRA')
  const chunks=[]
  let size=0
  await unseal(join(directory,'manifest.gcm'),passphrase,snapshot,'manifest',new Writable({
    write(b,_e,cb){size+=b.length;if(size>MAX_MANIFEST)cb(new Error('ARCHIVE_MANIFEST_LIMIT'));else{chunks.push(Buffer.from(b));cb()}}
  }))
  const m=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  requireThat(m.schema===SCHEMA && m.snapshot===snapshot && HEX.test(m.sourceDigest) &&
    m.recoveryVerified===false && Object.keys(m.sections).sort().join('|')===[...requiredSections].sort().join('|'),
    'ARCHIVE_MANIFEST_INVALID')
  for(const name of requiredSections) {
    const f=join(directory,name+'.gcm')
    const actual=await hashFile(f)
    requireThat(actual.sha256===m.sections[name]?.sha256 && actual.bytes===m.sections[name]?.bytes,
      'ARCHIVE_SECTION_HASH_MISMATCH')
    await unseal(f,passphrase,snapshot,name,new Writable({write(_b,_e,cb){cb()}}))
  }
  return m
}

// Target adapter is responsible for detached volume identity, stopped target,
// no external delivery and transactional cleanup. Verify ALL sections before
// any target is opened. No extraction into a live host path is implemented.
export async function restoreColdArchive({directory,snapshot,passphrase,requiredSections,target}) {
  const m=await verifyColdArchive({directory,snapshot,passphrase,requiredSections})
  await target.assertIndependent(m.sourceDigest)
  for(const name of requiredSections) {
    await target.assertIndependent(m.sourceDigest)
    const f=join(directory,name+'.gcm')
    const observed=await hashFile(f)
    requireThat(observed.sha256===m.sections[name].sha256 && observed.bytes===m.sections[name].bytes,
      'ARCHIVE_CHANGED_BEFORE_RESTORE')
    const out=await target.openSection(name)
    try {
      await unseal(f,passphrase,snapshot,name,out.stream)
      await out.finish()
    } catch(e) {
      await out.cancel()
      throw e
    }
  }
  return {snapshot,restoredSections:requiredSections.length,applicationRecoveryVerified:false}
}
