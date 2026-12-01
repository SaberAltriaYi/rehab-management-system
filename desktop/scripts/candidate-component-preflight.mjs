// Offline comparison with an independently selected R4.1 candidate manifest.
// This schema deliberately cannot certify a complete installation package.
import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { sha256 } from './runtime-tools.mjs'

const HEX = /^[a-f0-9]{64}$/
const layout = {
  core: ['candidate-jar', ['core-registration-v2.jar']],
  hep: ['candidate-jar', ['hep-v2.jar']],
  motion: ['overlay-only', ['app.py', 'maintenance.py']],
  owner: ['startup-source-only', ['http.mjs']],
  staff: ['not-provided', []]
}
export function validateCandidateManifest(value) {
  if (value?.schema !== 'rehab.r41-candidate-components/1' ||
      typeof value.candidate !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(value.candidate) ||
      typeof value.source?.receipt !== 'string' || !value.source.receipt ||
      !HEX.test(value.source.sha256 ?? '') ||
      Object.keys(value.components ?? {}).sort().join(',') !== Object.keys(layout).sort().join(','))
    throw Error('候选清单格式或来源不完整')
  for (const [name, [coverage, names]] of Object.entries(layout)) {
    const component = value.components[name]
    if (component?.coverage !== coverage || !Array.isArray(component.files) ||
        component.files.map(f => f?.name).sort().join(',') !== [...names].sort().join(',') ||
        component.files.some(f => !HEX.test(f?.sha256 ?? '')))
      throw Error('候选清单组件不完整或范围非法：' + name)
  }
  return value
}
function inspectFile(root, entry) {
  const result = { file: entry.name, expectedSha256: entry.sha256, actualSha256: null, status: 'MISSING' }
  if (!root) return result
  const file = join(resolve(root), entry.name)
  try {
    const base = resolve(root)
    if (!lstatSync(base).isDirectory() || realpathSync(base) !== base ||
        !lstatSync(file).isFile() || realpathSync(file) !== file)
      return { ...result, status: 'INVALID_PATH' }
    const actualSha256 = sha256(file)
    return { ...result, actualSha256, status: actualSha256 === entry.sha256 ? 'MATCH' : 'MISMATCH' }
  } catch (error) {
    return { ...result, status: error.code === 'ENOENT' ? 'MISSING' : 'READ_ERROR' }
  }
}
export function evaluateCandidateComponents({ manifest, artifactDir, ownerSourceDir }) {
  validateCandidateManifest(manifest)
  const components = Object.entries(layout).map(([name, [coverage]]) => {
    const files = manifest.components[name].files.map(entry =>
      inspectFile(name === 'owner' ? ownerSourceDir : artifactDir, entry))
    const matches = files.length > 0 && files.every(f => f.status === 'MATCH')
    const invalid = files.some(f => ['MISMATCH', 'INVALID_PATH', 'READ_ERROR'].includes(f.status))
    const status = name === 'staff' ? 'R4.1 组件待提供' :
      invalid ? 'FAILED' : name === 'owner' ?
        (matches ? 'PARTIAL_SOURCE_MATCH' : 'PARTIAL_SOURCE_UNVERIFIED') :
        matches ? (name === 'motion' ? 'OVERLAY_MATCH' : 'MATCH') : 'MISSING'
    return { component: name, coverage, status, files, ...(name === 'staff' ?
      { historicalImage: manifest.components.staff.historicalImage ?? null } : {}) }
  })
  const failed = components.some(c => c.status === 'FAILED' || c.status === 'MISSING')
  const selectedFilesMatch = components.slice(0, 3).every(c => ['MATCH','OVERLAY_MATCH'].includes(c.status))
  return {
    schema: 'rehab.r41-component-preflight/1', candidate: manifest.candidate,
    expectedSource: manifest.source, components, selectedFilesMatch,
    fullPackageReady: false, releaseAllowed: false,
    blockers: ['Owner 正式发布包待提供；启动源码指纹不是整包',
      'Staff R4.1 组件待提供；旧镜像不计入',
      'Motion 只核验指定 overlay，未核验完整运行包',
      '其他 R4.1 发布门禁独立保留'],
    exitCode: failed ? 1 : 2
  }
}
// The frozen 08 receipt has no separate component IDs for business artifacts.
// Its typed collections and exact, fixed artifact basenames identify the
// supported coverage. A source file with the same hash is not an artifact.
// Receipt paths are metadata only: never follow them to read other files.
export function verifyCandidateSource(manifest, receiptPath) {
  const result = { status:'UNVERIFIED', message:'来源未独立核验',
    receiptPath:null, declaredReceipt:manifest.source.receipt,
    expectedSha256:manifest.source.sha256, actualSha256:null,
    digestMatches:null, mappings:[], issues:[], publisherSignatureVerified:false }
  if (!receiptPath) return result
  result.receiptPath=resolve(receiptPath)
  result.status='FAILED'
  result.message='来源核对失败'
  const issue=(component,reason,details={})=>result.issues.push({component,reason,...details})
  let bytes
  try {
    const stat=lstatSync(result.receiptPath)
    if (!stat.isFile() || realpathSync(result.receiptPath)!==result.receiptPath)
      throw Error('RECEIPT_INVALID_PATH')
    if (stat.size>1024*1024) throw Error('RECEIPT_TOO_LARGE')
    bytes=readFileSync(result.receiptPath)
    if (bytes.length>1024*1024) throw Error('RECEIPT_TOO_LARGE')
  } catch (error) {
    issue('receipt',error.code==='ENOENT'?'RECEIPT_MISSING':'RECEIPT_UNREADABLE_OR_INVALID_PATH')
    return result
  }
  result.actualSha256=createHash('sha256').update(bytes).digest('hex')
  result.digestMatches=result.actualSha256===result.expectedSha256
  if (!result.digestMatches) {
    issue('receipt','RECEIPT_DIGEST_MISMATCH')
    return result
  }
  let receipt
  try { receipt=JSON.parse(bytes.toString('utf8')) }
  catch {issue('receipt','RECEIPT_INVALID_JSON');return result}
  // A unique row in the correct collection must match the exact filename;
  // the Owner row additionally needs the license-control startup identity.
  // Explicit component/coverage fields, if present, must not contradict it.
  const pathIsValid=p=>typeof p==='string'&&posix.isAbsolute(p)&&
    !p.includes('\\')&&!p.includes('\0')&&p===posix.normalize(p)
  function mapFile(component, coverage, entry, collection, rows, owner=false) {
    const map={component,coverage,file:entry.name,collection,expectedSha256:entry.sha256,
      receiptPath:null,receiptSha256:null,status:'FAILED'}
    result.mappings.push(map)
    if (!Array.isArray(rows)) {
      issue(component,'RECEIPT_COLLECTION_MISSING',{file:entry.name,collection});return
    }
    const matches=rows.filter(row=>typeof row?.path==='string'&&posix.basename(row.path)===entry.name&&
      (!owner||row.path.endsWith('/license-control/http.mjs')))
    if(matches.length!==1){
      issue(component,matches.length?'RECEIPT_MAPPING_AMBIGUOUS':'RECEIPT_MAPPING_MISSING',
        {file:entry.name,collection,count:matches.length});return
    }
    const row=matches[0]
    map.receiptPath=row.path
    map.receiptSha256=typeof row.sha256==='string'?row.sha256:null
    if(!pathIsValid(row.path)||
       (row.component!==undefined&&row.component!==component)||
       (row.coverage!==undefined&&row.coverage!==coverage)){
      issue(component,'RECEIPT_MAPPING_IDENTITY_OR_COVERAGE_MISMATCH',{file:entry.name,collection});return
    }
    if(!HEX.test(row.sha256??'')||row.sha256!==entry.sha256){
      issue(component,'RECEIPT_COMPONENT_HASH_MISMATCH',{file:entry.name,collection,
        expectedSha256:entry.sha256,receiptSha256:map.receiptSha256});return
    }
    map.status='MATCH'
  }
  for(const component of ['core','hep','motion','owner']){
    const item=manifest.components[component]
    for(const entry of item.files)mapFile(component,item.coverage,entry,
      component==='owner'?'sources':'businessArtifacts',
      component==='owner'?receipt?.sources:receipt?.businessArtifacts,component==='owner')
  }
  const staff={component:'staff',coverage:'historical-image-only',collection:'images',
    expectedHistoricalImage:manifest.components.staff.historicalImage??null,
    receiptHistoricalImage:null,status:'FAILED',countsAsPackage:false}
  result.mappings.push(staff)
  const images=Array.isArray(receipt?.images)?receipt.images.filter(row=>typeof row==='string'&&/^RUNNING_IMAGE staff(?: |$)/.test(row)):[]
  if(images.length!==1){
    issue('staff',images.length?'RECEIPT_MAPPING_AMBIGUOUS':'RECEIPT_MAPPING_MISSING',{collection:'images',count:images.length})
  }else{
    staff.receiptHistoricalImage=images[0].slice('RUNNING_IMAGE staff '.length)
    if(!/^sha256:[a-f0-9]{64}$/.test(staff.receiptHistoricalImage)||
       staff.receiptHistoricalImage!==staff.expectedHistoricalImage)
      issue('staff','RECEIPT_HISTORICAL_IMAGE_MISMATCH',{collection:'images'})
    else staff.status='HISTORICAL_MATCH'
  }
  if(!result.issues.length){
    result.status='MATCH'
    result.message='来源一致：预期值与独立指定构建收据一致（非发布者签名认证）'
  }
  return result
}
export function preflightFromManifest(manifestPath, artifactDir, ownerSourceDir, receiptPath) {
  if (!manifestPath || !artifactDir) throw Error('用法：check-runtime.mjs --candidate-components <预选清单> <待打包目录> [Owner源码目录]')
  const path = resolve(manifestPath)
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw Error('候选清单必须是普通本地文件')
  const bytes = readFileSync(path)
  if (bytes.length > 64 * 1024) throw Error('候选清单过大')
  const manifest=validateCandidateManifest(JSON.parse(bytes))
  const sourceVerification=verifyCandidateSource(manifest,receiptPath)
  const result = evaluateCandidateComponents({ manifest, artifactDir, ownerSourceDir })
  if(sourceVerification.status==='FAILED'){
    result.exitCode=1
    result.blockers.push(...sourceVerification.issues.map(issue=>
      '来源核对失败：'+issue.component+(issue.file?' / '+issue.file:'')+' / '+issue.reason))
  }else if(sourceVerification.status==='UNVERIFIED'){
    result.blockers.push('来源未独立核验')
  }
  const manifestSha256 = createHash('sha256').update(bytes).digest('hex')
  // When a separate Owner staging directory is supplied, also compare its
  // version-display manifest with the independently selected manifest.
  const ownerManifest = inspectFile(ownerSourceDir, {name:'candidate-component-manifest.json',sha256:manifestSha256})
  if (['MISMATCH','INVALID_PATH','READ_ERROR'].includes(ownerManifest.status)) {
    result.exitCode = 1
    result.blockers.push('Owner 页面预期清单与所选清单不一致或不可读取')
  } else if (ownerManifest.status === 'MISSING') {
    result.blockers.push('Owner 页面预期清单未核实')
  }
  return { ...result, sourceVerification, manifestPath: path, manifestSha256, ownerManifest,
    artifactDir: resolve(artifactDir), ownerSourceDir: ownerSourceDir ? resolve(ownerSourceDir) : null }
}
