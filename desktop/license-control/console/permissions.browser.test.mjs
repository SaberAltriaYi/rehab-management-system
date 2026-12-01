// Actual Chromium click test of the NEW Owner permission workspace.
// The HTTP origin, Core rights, tenant accounts and MFA token are synthetic.
// Never touches Mac1's real Owner/18443 or stores user credentials.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const tenantA = '77146a60-1d21-41b1-8687-4bf0e2892ed1'
const tenantB = 'b2f45bfa-2ee1-4d1a-99a0-a429fb8d27d1'
const mkUser = (tenant) => ({
  userId: tenant===tenantA ? 101 : 201,username:'demo-'+tenant.slice(0,3),
  nickname:'模拟成员',roleCodes:['tenant_admin'],therapist:false,
  effectiveMenuIds:[9000,9700],effectivePermissions:['rehab:motion:query']
})
const catalog=[
  {id:9000,parentId:0,name:'康复业务',permission:'',type:1,module:'康复',
    protected:true,selected:true},
  {id:9700,parentId:9000,name:'动作查询',permission:'rehab:motion:query',
    type:3,module:'运动',protected:false,selected:true},
  {id:9800,parentId:9000,name:'患者查看',permission:'rehab:patient:view',
    type:3,module:'患者',protected:false,selected:false},
  {id:9801,parentId:9000,name:'患者隐私治理',
    permission:'rehab:patient:data-governance',type:3,module:'患者',
    protected:true,selected:false}
]
const state = {
  [tenantA]:{version:'v1',features:[9000,9700],therapist:false,hepGranted:false,history:[]},
  [tenantB]:{version:'v1',features:[9000,9700],therapist:false,hepGranted:false,history:[]}
}
const stats={reads:0,previews:0,writes:0,restores:0,refused:0,ownerMfaSaves:0}
function snapshot(tenant) {
  const s=state[tenant]
  return {tenantId:tenant===tenantA?162:163,tenantUuid:tenant,
    organization:tenant===tenantA?'模拟 A 康复中心':'模拟 B 康复中心',
    planId:2,packageId:114,packageName:'模拟独立业务套餐',
    packageUsedByTenants:1,features:s.features,source:'CORE_DB_036',
    version:s.version,hepReadiness:{serviceEnabled:true,hepRoleTemplateReady:true,authorCount:s.hepGranted?1:0},
    catalog:catalog.map(x=>({...x,selected:s.features.includes(x.id)})),
    roles:[{id:164,name:'机构管理员',code:'tenant_admin',actualCount:2,
      dataScope:1,templateFixed:true,assignable:false,menuIds:s.features},
      {id:165,name:'治疗师',code:'tenant_rehab_therapist',actualCount:1,
        dataScope:5,templateFixed:true,assignable:true,menuIds:[9000]}],
    members:[{...mkUser(tenant),therapist:s.therapist,
      roleCodes:s.therapist?['tenant_admin','tenant_rehab_therapist']:['tenant_admin'],
      effectiveMenuIds:s.features,
      effectivePermissions:s.features.includes(9800)?
        ['rehab:motion:query','rehab:patient:view']:['rehab:motion:query']},
      {userId:tenant===tenantA?102:202,username:'hep-qa',nickname:'模拟家庭训练人员',
        therapist:true,hepGranted:s.hepGranted,
        roleCodes:s.hepGranted?['tenant_rehab_therapist','tenant_rehab_hep_author']:['tenant_rehab_therapist'],
        effectiveMenuIds:s.features,effectivePermissions:[]}]}
}
function impact(tenant,change) {
  const before=state[tenant].features
  const added=change.menuIds.filter(id=>!before.includes(id))
  const removed=before.filter(id=>!change.menuIds.includes(id))
  return {addedMenuIds:added,removedMenuIds:removed,affectedUsers:[{
    userId:tenant===tenantA?101:201,username:'模拟成员',
    addedMenuIds:added,removedMenuIds:removed,
    continuedCount:before.length-removed.length}],
    affectedUsersCount:1}
}
const asset = path => path.endsWith('/owner/console')
  ? readFileSync(new URL('./index.html',import.meta.url))
  : readFileSync(new URL('./'+path.split('/').pop(),import.meta.url))

async function browser(url,profile,evidenceDir) {
  const child=spawn(chrome,[
    '--headless=new','--no-sandbox','--disable-gpu','--no-first-run',
    '--disable-dev-shm-usage','--disable-extensions','--disable-background-networking',
    '--remote-debugging-port=0','--remote-allow-origins=http://localhost',
    '--user-data-dir='+profile,'--window-size=1440,950',url
  ],{stdio:'ignore'})
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  let socket
  try{
    const portFile=join(profile,'DevToolsActivePort')
    for(let i=0;i<100&&!existsSync(portFile);i++)await sleep(70)
    assert.ok(existsSync(portFile))
    const port=Number(readFileSync(portFile,'utf8').split('\n')[0])
    let page
    for(let i=0;i<70;i++){
      // Chrome writes DevToolsActivePort just before the debugging listener
      // is accepting connections. Retry transient ECONNREFUSED instead of
      // making the whole browser test nondeterministically fail at startup.
      try {
        const response=await fetch('http://127.0.0.1:'+port+'/json/list')
        if(response.ok) {
          const tabs=await response.json()
          page=tabs.find(x=>x.type==='page' && x.url.startsWith(url))
          if(page)break
        }
      } catch(error) {
        if(i===69)throw error
      }
      await sleep(80)
    }
    assert.ok(page?.webSocketDebuggerUrl)
    socket=new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve,reject)=>{
      socket.addEventListener('open',resolve,{once:true})
      socket.addEventListener('error',reject,{once:true})
    })
    let id=0
    const pending=new Map()
    socket.addEventListener('message',event=>{
      const msg=JSON.parse(event.data)
      const item=pending.get(msg.id)
      if(item){pending.delete(msg.id);item(msg)}
    })
    async function command(method,params={}) {
      const messageId=++id
      const response=new Promise(resolve=>pending.set(messageId,resolve))
      socket.send(JSON.stringify({id:messageId,method,params}))
      const data=await response
      assert.ok(!data.error && !data.result?.exceptionDetails,'Chrome CDP command failed '+method)
      return data.result
    }
    const evaluate=async expression=>(await command('Runtime.evaluate',
      {expression,returnByValue:true,awaitPromise:true})).result?.value
    // DevTools may attach before the ES-module scripts have registered their
    // event listeners. Wait for the complete document and one event-loop tick,
    // instead of a timing-dependent login click on an uninitialized form.
    let pageReady=false
    for(let i=0;i<75;i++){
      try {
        if(await evaluate('document.readyState==="complete" && document.getElementById("login-form")!==null')){
          pageReady=true;break
        }
      }catch{}
      await sleep(80)
    }
    assert.ok(pageReady,'Synthetic Owner module page did not become ready')
    await sleep(230)
    const program=`(async()=>{
      const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
      const ready=async cb=>{
        for(let i=0;i<125;i++){if(cb())return true;await sleep(50)}
        return false
      }
      const el=id=>document.getElementById(id)
      const marks={}
      try {
        el('login-form').elements.namedItem('username').value='demo'
        el('login-form').elements.namedItem('password').value='synthetic'
        el('login-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))
        el('login-form').elements.namedItem('totp').value='123456'
        el('login-form').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}))
        if(!await ready(()=>el('applications').children.length===2))throw Error('APPLICATION_LIST_NOT_LOADED')
        const rows=[...el('applications').children]
        const first=rows.find(x=>x.textContent.includes('模拟 A 康复中心'))
        const second=rows.find(x=>x.textContent.includes('模拟 B 康复中心'))
        if(!first||!second)throw Error('TWO_INSTITUTIONS_NOT_RENDERED')
        if(!await ready(()=>el('detail-name').textContent.includes('模拟 A 康复中心')&&el('owner-content').getAttribute('aria-busy')==='false'&&el('permission-workspace').getAttribute('aria-busy')!=='true'))throw Error('DEFAULT_DETAIL_FAIL')
        if(!await ready(()=>el('tenant-status').textContent.includes('员工席位')))throw Error('MAINTAIN_CONTEXT_FAIL')
        marks.noDuplicateDailyEntry=!document.querySelector('[data-detail=permissions]')&&!document.querySelector('[data-detail=license]')
        document.querySelector('.owner-nav [data-view=settings]').click()
        const tenantPicker=el('maintenance-tenant')
        tenantPicker.value=[...tenantPicker.options].find(o=>o.textContent==='模拟 A 康复中心').value
        el('maintenance-permissions').click()
        if(!await ready(()=>!el('permission-workspace').hidden&&el('permission-workspace').getAttribute('aria-busy')==='false'&&el('permission-context').textContent.includes('模拟 A 康复中心')&&el('permission-state').textContent.includes('已从 Core 回读')))throw Error('WORKSPACE_NOT_LOADED')
        marks.clickable=el('permission-workspace').hidden===false
        marks.correctTenant=el('permission-context').textContent.includes('模拟 A 康复中心')
        marks.roles=el('permission-roles').textContent.includes('机构管理员')&&
          el('permission-roles').textContent.includes('治疗师')
        marks.member=el('permission-members').textContent.includes('demo-771')
        marks.protectedDisabled=[...el('permission-features').querySelectorAll('label')]
          .filter(x=>x.textContent.includes('患者隐私治理'))
          .every(x=>x.querySelector('input')?.disabled===true)
        const moduleFilter=el('permission-module-filter')
        moduleFilter.value='运动';moduleFilter.dispatchEvent(new Event('change',{bubbles:true}))
        marks.moduleFilter=el('permission-features').textContent.includes('动作查询')&&!el('permission-features').textContent.includes('患者查看')
        moduleFilter.value='';moduleFilter.dispatchEvent(new Event('change',{bubbles:true}))
        const patient=[...el('permission-features').querySelectorAll('label')].find(
          x=>x.textContent.includes('患者查看'))
        if(!patient)throw Error('PATIENT_CHECKBOX_MISSING')
        const checkbox=patient.querySelector('input')
        checkbox.click()
        el('permission-preview').click()
        if(!await ready(()=>el('permission-impact').textContent.includes('新增 1 项')))throw Error('PREVIEW_FAILED')
        marks.previewImpact=el('permission-impact').textContent.includes('受影响成员 1 人')
        const confirm=async()=>{if(!await ready(()=>el('operation-dialog').open))throw Error('DIALOG_MISSING');el('dialog-confirm').click()}
        el('permission-commit').click()
        await confirm()
        if(!await ready(()=>el('permission-save-status').textContent.includes('保存成功')))throw Error('COMMIT_READBACK_FAILED')
        marks.saved=el('permission-save-status').textContent.includes('已从 Core 回读')
        marks.readback=el('permission-context').textContent.includes('当前功能：3')
        marks.audit=el('permission-history').textContent.includes('操作人')
        const restore=[...el('permission-history').querySelectorAll('button')]
          .find(x=>x.textContent.includes('预览恢复'))
        if(!restore)throw Error('RESTORE_PREVIEW_BUTTON_MISSING')
        restore.click()
        if(!await ready(()=>el('permission-impact').textContent.includes('受控恢复')))throw Error('RESTORE_PREVIEW_FAILED')
        el('permission-commit').click()
        await confirm()
        if(!await ready(()=>el('permission-save-status').textContent.includes('保存成功')&&
            el('permission-context').textContent.includes('当前功能：2')))throw Error('RESTORE_COMMIT_FAILED')
        marks.restored=true
        const hepLabel=[...el('permission-members').querySelectorAll('label')].find(
          x=>x.textContent.includes('家庭训练业务权限'))
        if(!hepLabel||hepLabel.querySelector('input').disabled)throw Error('HEP_CHECKBOX_MISSING_OR_DISABLED')
        hepLabel.querySelector('input').click()
        el('permission-preview').click()
        if(!await ready(()=>!el('permission-commit').disabled))throw Error('HEP_PREVIEW_FAILED')
        el('permission-commit').click()
        await confirm()
        if(!await ready(()=>el('permission-history').textContent.includes('家庭训练授权调整 1 人')))throw Error('HEP_AUDIT_FAILED')
        marks.hepAudit=true
        marks.hepReadback=[...el('permission-members').querySelectorAll('label')].find(
          x=>x.textContent.includes('家庭训练业务权限')).querySelector('input').checked
        const hepRestore=[...el('permission-history').querySelectorAll('button')].find(x=>x.textContent.includes('预览恢复')&&!x.disabled)
        hepRestore.click()
        if(!await ready(()=>el('permission-impact').textContent.includes('受控恢复')))throw Error('HEP_RESTORE_PREVIEW_FAILED')
        el('permission-commit').click()
        await confirm()
        if(!await ready(()=>[...el('permission-members').querySelectorAll('label')].find(
          x=>x.textContent.includes('家庭训练业务权限'))?.querySelector('input').checked===false))throw Error('HEP_RESTORE_READBACK_FAILED')
        marks.hepRestored=true
        marks.otherTenantUnaffected=window.__mockOtherTenantUnchanged===true
        document.body.setAttribute('data-permission-ui-test',JSON.stringify(marks))
      } catch(e) {
        document.body.setAttribute('data-permission-ui-test',JSON.stringify({error:String(e),
          marks,phase:el('permission-state')?.textContent?.slice(0,100),
          save:el('permission-save-status')?.textContent?.slice(0,100),
          impact:el('permission-impact')?.textContent?.slice(0,350)}))
      }
    })()`
    await evaluate(program)
    const result=await evaluate('document.body.getAttribute("data-permission-ui-test")')
    assert.ok(result,'Synthetic Chrome did not complete')
    if(evidenceDir){
      const image=(await command('Page.captureScreenshot',
        {format:'png',captureBeyondViewport:false})).data
      writeFileSync(join(evidenceDir,'owner-permissions-synthetic-ui.png'),
        Buffer.from(image,'base64'))
    }
    return JSON.parse(result)
  }finally{
    socket?.close()
    child.kill('SIGTERM')
    await sleep(350)
    if(!child.killed)child.kill('SIGKILL')
  }
}

test('Chromium synthetic UI: Owner maintain → edit → preview → save → audit → restore; B isolation',
  {skip:!existsSync(chrome)},async()=>{
    const dir=mkdtempSync(join(tmpdir(),'owner-permission-ui-'))
    let pending=null
    let pendingRestore=null
    let revision=1
    let server
    let markedA=false
    try{
      server=createServer(async(req,res)=>{
        const path=req.url
        res.setHeader('cache-control','no-store')
        if(path==='/owner/console' ||
            ['/owner/console/app.mjs','/owner/console/permissions.mjs',
              '/owner/console/policy.mjs','/owner/console/styles.css'].includes(path)){
          res.setHeader('content-type',path.endsWith('.mjs')?'text/javascript':
            path.endsWith('.css')?'text/css':'text/html')
          res.end(asset(path));return
        }
        if(req.method==='POST'&&path==='/owner/v1/login'){
          res.setHeader('content-type','application/json')
          res.end(JSON.stringify({token:'S'.repeat(43)}));return
        }
        if(path==='/owner/v1/applications'){
          res.setHeader('content-type','application/json')
          res.end(JSON.stringify({adminRecoveryEnabled:false,provisioningConfigured:true,
            activationEmailConfigured:false,applications:[
              {id:'d61517fa-1a32-4663-a617-92febd79d7cb',
                tenantId:tenantA,installationId:tenantA,
                organization:'模拟 A 康复中心',status:'APPROVED',
                provisioningStatus:'ACTIVE',mainTenantId:162},
              {id:'9e195782-73a4-402e-b72a-2d78316e4557',
                tenantId:tenantB,installationId:tenantB,
                organization:'模拟 B 康复中心',status:'APPROVED',
                provisioningStatus:'ACTIVE',mainTenantId:163}]}));return
        }
        if(path==='/owner/v1/audit'){
          res.setHeader('content-type','application/json')
          res.end(JSON.stringify({audit:[]}));return
        }
        if(path==='/owner/v1/tenants/'+tenantA||path==='/owner/v1/tenants/'+tenantB){
          res.setHeader('content-type','application/json')
          res.end(JSON.stringify({tenant:{tenantId:path.endsWith(tenantA)?tenantA:tenantB,
            status:'ACTIVE',seatLimit:20,maxInstallations:1,
            revocationEpoch:0,expiresAt:'2027-11-12T00:00:00.000Z',
            modules:['rehab','motion']}}));return
        }
        const parts=/^\/owner\/v1\/tenants\/([0-9a-f-]{36})\/permissions\/(snapshot|history|preview|commit|restore-preview)$/.exec(path)
        if(parts){
          const [,tenant,action]=parts
          res.setHeader('content-type','application/json')
          const data=await (async()=>{
            if(tenant!==tenantA){stats.refused++;return{error:'SYNTHETIC_WRONG_TENANT'}}
            if(action==='snapshot'){stats.reads++;return snapshot(tenant)}
            if(action==='history')return{version:state[tenant].version,
              events:state[tenant].history.map(x=>({...x,
                canRestore:x.afterVersion===state[tenant].version}))}
            const chunks=[]
            for await(const part of req)chunks.push(part)
            const payload=JSON.parse(Buffer.concat(chunks).toString())
            if(action==='preview'){
              const change=payload.change
              pending={change,version:state[tenant].version}
              stats.previews++
              return {previewToken:'signed-synthetic-preview-'+revision,
                expiresInSeconds:120,version:state[tenant].version,
                impact:impact(tenant,change)}
            }
            if(action==='restore-preview'){
              const old=state[tenant].history.find(
                entry=>entry.operationId===payload.operationId)
              if(!old || old.afterVersion!==state[tenant].version)
                return{error:'RESTORE_HAS_DEPENDENT_CHANGES'}
              stats.restores++
              pending={change:{menuIds:old.beforeFeatures,staffChanges:[],
                  hepStaffChanges:(old.hepStaffDeltas||[]).map(d=>({userId:d.userId,enabled:d.before})),
                  requestId:payload.requestId},version:state[tenant].version}
              return{previewToken:'signed-synthetic-restore-'+revision,
                expiresInSeconds:120,version:state[tenant].version,
                impact:impact(tenant,pending.change)}
            }
            if(action==='commit'){
              if(!pending || pending.version!==state[tenant].version)
                return{error:'PERMISSION_VERSION_CONFLICT'}
              const before=state[tenant].features
              const change=pending.change
              const beforeHep=state[tenant].hepGranted
              const hepChange=(change.hepStaffChanges||[]).find(x=>x.userId===102)
              if(hepChange)state[tenant].hepGranted=hepChange.enabled
              revision++
              state[tenant].features=change.menuIds
              state[tenant].version='v'+revision
              const op={operationId:change.requestId,actor:'syntheticowner',
                at:'2026-11-21 14:45:00',
                added:change.menuIds.filter(x=>!before.includes(x)),
                removed:before.filter(x=>!change.menuIds.includes(x)),
                staffDeltas:[],hepStaffDeltas:hepChange&&beforeHep!==hepChange.enabled?
                  [{userId:102,before:beforeHep,after:hepChange.enabled}]:[],
                beforeFeatures:before,afterVersion:state[tenant].version}
              state[tenant].history.unshift(op)
              stats.writes++
              pending=null
              markedA=true
              return{status:'APPLIED',operationId:change.requestId,
                version:state[tenant].version,reloadRequired:true}
            }
            return{error:'INVALID_ACTION'}
          })()
          if(data.error)res.statusCode=409
          res.end(JSON.stringify(data));return
        }
        res.statusCode=404
        res.setHeader('content-type','application/json')
        res.end(JSON.stringify({error:'NOT_FOUND'}))
      })
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
      const url='http://127.0.0.1:'+server.address().port+'/owner/console'
      const evidence=process.env.REHAB_PM_EVIDENCE_DIR
      const result=await browser(url,join(dir,'chrome-profile'),evidence)
      assert.equal(result.error,undefined,JSON.stringify(result))
      for(const key of ['clickable','correctTenant','roles','member','protectedDisabled','noDuplicateDailyEntry',
        'moduleFilter','previewImpact','saved','readback','audit','restored','hepAudit','hepReadback','hepRestored']){
        assert.equal(result[key],true,key+': '+JSON.stringify(result))
      }
      assert.equal(state[tenantA].features.length,2)
      assert.equal(state[tenantB].features.length,2)
      assert.equal(state[tenantB].version,'v1')
      assert.equal(state[tenantA].hepGranted,false)
      assert.equal(state[tenantB].hepGranted,false)
      assert.equal(stats.writes,4)
      assert.equal(stats.restores,2)
      assert.equal(markedA,true)
      console.log('SYNTHETIC_OWNER_BROWSER',JSON.stringify({...stats,tenantBUnchanged:true}))
    }finally{
      if(server)await new Promise(resolve=>server.close(resolve))
      rmSync(dir,{recursive:true,force:true})
    }
  })
