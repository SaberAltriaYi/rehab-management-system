import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const waitFor=async(fn,label)=>{
  for(let i=0;i<120;i++){if(await fn())return;await sleep(100)}
  throw new Error(label)
}
const prefix='rehab.owner.application.'
const id='b2f45bfa-2ee1-4a84-b0d7-402813908c51'

// Real browser, actual candidate assets, disposable synthetic HTTP only.
// No live Owner, Core, MFA, staff account, or registration credentials.
test('registration draft and uncertain submission survive browser refresh with the same request', {
  skip:!existsSync(chrome),timeout:60000
},async()=>{
  const root=mkdtempSync(join(tmpdir(),'r41-registration-browser-'))
  let child,socket,server,phase='reject',created=false
  const keys=[]
  const assets={
    '/owner/register':['register.html','text/html'],
    '/owner/register.mjs':['register.mjs','text/javascript'],
    '/owner/console/styles.css':['styles.css','text/css']
  }
  const status={submissionState:'EXISTS',applicationId:id,statusLabel:'待审批',
    ruleVersion:'RULE_A_V1',accountBound:true,provisioningStatus:'PENDING',canActivate:false,canResubmit:false}
  try{
    server=createServer(async(req,res)=>{
      const send=(code,body)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(body))}
      if(req.method==='GET'&&assets[req.url]){
        const [file,type]=assets[req.url]
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store'})
        return res.end(readFileSync(new URL(file,import.meta.url)))
      }
      if(req.method!=='POST')return send(404,{})
      let body
      try {const chunks=[];for await(const c of req)chunks.push(c);body=JSON.parse(Buffer.concat(chunks))}catch{return send(400,{})}
      if(req.url==='/public/v1/applications'){
        keys.push(body.requestKey)
        if(phase==='reject')return send(400,{error:'INVALID_ORGANIZATION'})
        if(phase==='uncertain')return send(500,{error:'INTERNAL_ERROR'})
        // Simulate server commit followed by a lost/error receipt.
        created=true
        return send(500,{error:'INTERNAL_ERROR'})
      }
      if(req.url==='/public/v1/applications/submission-status'){
        return send(200,created&&body.requestKey===keys[0]?status:{submissionState:'NOT_FOUND'})
      }
      if(req.url==='/public/v1/applications/status')return send(200,status)
      return send(404,{})
    })
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    const url='http://127.0.0.1:'+server.address().port+'/owner/register'
    child=spawn(chrome,['--headless=new','--disable-gpu','--disable-extensions',
      '--disable-background-networking','--no-first-run','--remote-debugging-port=0',
      '--user-data-dir='+root,url],{stdio:'ignore'})
    const portFile=join(root,'DevToolsActivePort')
    await waitFor(()=>existsSync(portFile),'Chrome unavailable')
    const port=Number(readFileSync(portFile,'utf8').split('\n')[0])
    let page
    await waitFor(async()=>{
      const tabs=await fetch('http://127.0.0.1:'+port+'/json/list').then(r=>r.json())
      page=tabs.find(t=>t.type==='page'&&t.url===url);return !!page
    },'Chrome registration page unavailable')
    socket=new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true})})
    let next=0
    const pending=new Map()
    socket.addEventListener('message',event=>{
      const msg=JSON.parse(event.data), fn=pending.get(msg.id)
      if(fn){pending.delete(msg.id);fn(msg)}
    })
    async function rpc(method,params={}){
      const id=++next
      const answer=new Promise(resolve=>pending.set(id,resolve))
      socket.send(JSON.stringify({id,method,params}))
      const msg=await answer
      if(msg.error||msg.result?.exceptionDetails)throw Error('CDP command failed')
      return msg.result
    }
    const ev=async expression=>(await rpc('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})).result?.value
    const ready=()=>waitFor(()=>ev('document.readyState==="complete" && !!document.getElementById("register-form")'),'page not ready')
    const state=()=>ev('sessionStorage.getItem('+JSON.stringify(prefix+'request-state')+')')
    const reload=async()=>{await rpc('Page.reload');await sleep(400);await ready()}
    const submit=async()=>ev(`(()=>{
      const f=document.getElementById('register-form'),p=f.elements.namedItem('adminPassword')
      p.value=Array.from(crypto.getRandomValues(new Uint8Array(6)),x=>x.toString(16).padStart(2,'0')).join('')
      f.elements.namedItem('confirmPassword').value=p.value
      f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));return true
    })()`)
    const draftSafe=()=>ev(`(()=>{
      const d=JSON.parse(sessionStorage.getItem('rehab.owner.application.request-draft')||'{}')
      return Object.keys(d).sort().join(',')==='adminUsername,applicationKind,contactEmail,contactName,contactPhone,organization,region'
    })()`)
    await ready();await sleep(200)
    await ev(`(()=>{
      const f=document.getElementById('register-form')
      for(const [k,v] of Object.entries({organization:'合成机构甲',contactName:'合成联系人',adminUsername:'syntheticadmin',contactEmail:'qa@example.invalid',contactPhone:'',region:'合成地区'}))f.elements.namedItem(k).value=v
      return true
    })()`)
    await submit()
    await waitFor(async()=>await state()==='REJECTED','definite rejection not shown')
    assert.equal(await ev('document.getElementById("result").textContent.includes("本次未生成申请")'),true)
    assert.equal(await draftSafe(),true)
    await reload()
    assert.equal(await ev('document.getElementById("register-form").elements.namedItem("organization").value==="合成机构甲"'),true)
    assert.equal(await ev('document.getElementById("register-form").elements.namedItem("adminPassword").value===""'),true)
    phase='uncertain'
    await ev('document.getElementById("register-form").elements.namedItem("organization").value="合成机构乙"')
    await submit()
    await waitFor(async()=>await state()==='PENDING'&&keys.length===2,'uncertain submission missing')
    await waitFor(()=>ev('document.getElementById("result").textContent.includes("目前尚未查到申请")'),'uncertain status missing')
    await reload()
    assert.equal(await ev('document.getElementById("register-form").elements.namedItem("organization").value==="合成机构乙"'),true)
    assert.equal(await draftSafe(),true)
    // Changed fields cannot create another request while prior result unknown.
    await ev('document.getElementById("register-form").elements.namedItem("organization").value="合成机构丙"')
    await submit()
    await waitFor(()=>ev('document.getElementById("result").textContent.includes("上次提交仍待确认")'),'changed-field protection missing')
    assert.equal(keys.length,2)
    await ev('document.getElementById("register-form").elements.namedItem("organization").value="合成机构乙"')
    phase='lost'
    await submit()
    await waitFor(async()=>await state()==='EXISTS','lost receipt was not recovered')
    assert.equal(keys.length,3);assert.equal(new Set(keys).size,1)
    assert.equal(await ev('document.getElementById("submit").disabled'),true)
    assert.equal(await ev('sessionStorage.getItem("rehab.owner.application.request-draft")===null'),true)
    assert.equal(await ev('document.getElementById("application-id").value'),id)
  }finally{
    socket?.close();child?.kill('SIGTERM');await sleep(300)
    if(server?.listening)await new Promise(resolve=>server.close(resolve))
    rmSync(root,{recursive:true,force:true})
  }
})
