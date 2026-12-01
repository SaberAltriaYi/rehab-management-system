import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,realpath,rm,readdir,readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {Readable,Writable} from 'node:stream'
import {captureColdArchive,verifyColdArchive,restoreColdArchive} from './r4_cold_archive.mjs'

const password=randomBytes(32).toString('hex')
const digest=createHash('sha256').update('synthetic-nonclinical-cold-source').digest('hex')
const sections=['core-db','hep-db','redis-state','core-files','hep-media','motion-data',
  'owner-state','runtime-config','old-images','protected-references']
const snapshot='SYNTHETIC-R4-COLD-ARCHIVE'
function provider({changed=false,failed=false}={}){
  let count=0
  return {
    async readPinnedColdState(){return {digest:changed&&++count>4?'0'.repeat(64):digest}},
    async openSection(name){
      return {stream:Readable.from([Buffer.from('nonclinical marker '+name)]),
        async finish(){if(failed&&name==='hep-db')throw Error('SYNTHETIC_PRODUCER_FAILED')},
        async cancel(){}}
    }
  }
}
async function fixture(fn){
  const root=await realpath(await mkdtemp(join(tmpdir(),'r4-cold-archive-test-')))
  try {await fn(root)} finally {await rm(root,{recursive:true,force:true})}
}

test('all ten sections stream, authenticate and restore; never claim recovery qualified',async()=>{
  await fixture(async root=>{
    const directory=join(root,snapshot)
    const result=await captureColdArchive({destination:directory,snapshot,passphrase:password,
      source:provider(),requiredSections:sections})
    assert.equal(result.sections,10);assert.equal(result.recoveryVerified,false)
    const manifest=await verifyColdArchive({directory,snapshot,passphrase:password,requiredSections:sections})
    assert.equal(manifest.recoveryVerified,false)
    const restored={}
    const target={
      async assertIndependent(d){assert.equal(d,digest)},
      async openSection(name){
        const chunks=[]
        return {stream:new Writable({write(b,_e,cb){chunks.push(Buffer.from(b));cb()}}),
          async finish(){restored[name]=Buffer.concat(chunks).toString()},async cancel(){}}
      }
    }
    const receipt=await restoreColdArchive({directory,snapshot,passphrase:password,
      requiredSections:sections,target})
    assert.equal(receipt.applicationRecoveryVerified,false)
    for(const name of sections)assert.equal(restored[name],'nonclinical marker '+name)
    await assert.rejects(captureColdArchive({destination:directory,snapshot,passphrase:password,
      requiredSections:sections,source:provider()}),/DESTINATION_EXISTS/)
    let opened=false
    const neverTarget={async assertIndependent(){opened=true;throw Error('should not open')}}
    await assert.rejects(restoreColdArchive({directory,snapshot,passphrase:'wrong-password-is-long-enough',
      requiredSections:sections,target:neverTarget}))
    assert.equal(opened,false)
    const file=join(directory,'core-db.gcm')
    const bytes=await readFile(file);bytes[bytes.length-18]^=1;await writeFile(file,bytes)
    await assert.rejects(restoreColdArchive({directory,snapshot,passphrase:password,
      requiredSections:sections,target:neverTarget}))
    assert.equal(opened,false)
  })
})

test('producer interruption and cold-source drift never publish a recovery point',async()=>{
  for(const options of [{failed:true},{changed:true}]){
    await fixture(async root=>{
      await assert.rejects(captureColdArchive({destination:join(root,snapshot),snapshot,passphrase:password,
        requiredSections:sections,source:provider(options)}))
      assert.deepEqual(await readdir(root),[])
    })
  }
})
