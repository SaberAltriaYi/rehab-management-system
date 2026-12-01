// Candidate-only Chromium acceptance: built Core UI, built patient H5, and
// Owner public registration. All content is served from isolated in-memory
// loopback HTTP servers; no Core/Owner/HEP production API is contacted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join, extname, normalize, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const patient = process.env.HEP_PATIENT_BUILD
const evidence = process.env.ENTRY_FLOW_SCREENSHOTS
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const type = { '.html':'text/html; charset=utf-8', '.js':'application/javascript',
  '.mjs':'application/javascript',
  '.css':'text/css', '.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2',
  '.json':'application/json','.ico':'image/x-icon' }
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms))

async function server(rootDir,owner=false) {
  const http=createServer((req,res)=>{
    if(req.method!=='GET') {res.writeHead(405);res.end();return}
    const pathname = new URL(req.url,'http://127.0.0.1').pathname
    let path
    if(owner) {
      if(pathname==='/owner/register') path=join(rootDir,'register.html')
      else if(pathname==='/owner/register.mjs') path=join(rootDir,'register.mjs')
      else if(pathname==='/owner/console/styles.css') path=join(rootDir,'styles.css')
      else {res.writeHead(404);res.end();return}
    } else {
      const cleaned=normalize(pathname).replace(/^\/+/, '') || 'index.html'
      path=resolve(rootDir,cleaned)
      if(!path.startsWith(rootDir+'/')&&!path.endsWith('/index.html')) {res.writeHead(403);res.end();return}
      if(!existsSync(path)||!statSync(path).isFile()||pathname==='/login') path=join(rootDir,'index.html')
    }
    try {
      const buffer=readFileSync(path)
      res.writeHead(200,{'Content-Type':type[extname(path)]||'application/octet-stream',
        'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})
      res.end(buffer)
    }catch {res.writeHead(404);res.end()}
  })
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve))
  return {base:'http://127.0.0.1:'+http.address().port,stop:()=>new Promise(resolve=>http.close(resolve))}
}
async function snapshot(label,url,expected,viewport={width:1250,height:950},fragmentScrub=false) {
  const profile=mkdtempSync(join(tmpdir(),'rehab-entry-chrome-'))
  const child=spawn(chrome,['--headless=new','--no-sandbox','--disable-gpu','--no-first-run',
    '--disable-extensions','--disable-background-networking','--disable-dev-shm-usage',
    '--disable-default-apps','--remote-debugging-port=0','--remote-allow-origins=*',
    '--user-data-dir='+profile,'--window-size='+viewport.width+','+viewport.height,'about:blank'],
    {stdio:'ignore'})
  let socket
  try {
    const portFile=join(profile,'DevToolsActivePort')
    for(let i=0;i<100&&!existsSync(portFile);i++) await sleep(100)
    assert.ok(existsSync(portFile),'Chrome did not start')
    const port=Number(readFileSync(portFile,'utf8').split('\n')[0])
    let page
    for(let i=0;i<90;i++){
      try{
        const tabs=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()
        page=tabs.find(t=>t.type==='page')
        if(page)break
      }catch{}
      await sleep(100)
    }
    assert.ok(page?.webSocketDebuggerUrl,'Chromium DevTools page unavailable')
    socket=new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});
      socket.addEventListener('error',reject,{once:true})})
    let serial=0
    const pending=new Map()
    socket.addEventListener('message',event=>{
      const msg=JSON.parse(event.data),cb=pending.get(msg.id)
      if(cb){pending.delete(msg.id);cb(msg)}
    })
    async function cd(method,params={}){
      const id=++serial
      const response=new Promise(resolve=>pending.set(id,resolve))
      socket.send(JSON.stringify({id,method,params}))
      const msg=await response
      assert.ok(!msg.error,method+': '+JSON.stringify(msg.error))
      return msg.result
    }
    const js=async expression=>(await cd('Runtime.evaluate',
      {expression,returnByValue:true,awaitPromise:true})).result?.value
    await cd('Runtime.enable')
    await cd('Page.enable')
    await cd('Network.enable')
    // Block local existing production and shared services from a static-only
    // test browser. Only the exact ephemeral static port may receive traffic.
    await cd('Network.setBlockedURLs',{urls:[
      '*://127.0.0.1:18443/*','*://localhost:18443/*','*://127.0.0.1:9444/*',
      '*://127.0.0.1:8088/*','*://127.0.0.1:5191/*',
      '*://127.0.0.1:48090/*','https://*','http://*example*'
    ]})
    await cd('Emulation.setDeviceMetricsOverride',{
      width:viewport.width,height:viewport.height,deviceScaleFactor:1,mobile:viewport.width<600})
    await cd('Page.navigate',{url})
    let details={text:'',url:''}
    let found=false
    for(let i=0;i<100;i++){
      await sleep(200)
      try{
        details=await js('({text:document.body.innerText.slice(0,10000),url:location.href})')
        if(expected.every(s=>details?.text?.includes(s))) {found=true;break}
      }catch{}
    }
    assert.ok(found,label+' not rendered in actual compiled Chromium UI. DOM: '+JSON.stringify(details).slice(0,1700))
    if(fragmentScrub) {
      assert.ok(!details.url.includes('invite='),'One-time invitation remained in browser URL')
      assert.ok(details.text.includes('已收到一次性家庭训练邀请'),
        'Invitation must reach patient login, not a generic training page')
    }
    if(label==='owner-register') {
      const toggled=await js('(()=>{const radio=document.querySelector(\'input[name="applicationKind"][value="PERSONAL_STUDIO"]\'); radio.click();return {checked:radio.checked,label:document.getElementById("organization-label")?.innerText}})()')
      assert.equal(toggled.checked,true)
      assert.ok(toggled.label.includes('个人')||toggled.label.includes('工作室'),JSON.stringify(toggled))
    }
    if(label==='core-login') {
      const links=await js('Array.from(document.querySelectorAll("a")).map(a=>({text:a.innerText,url:a.href}))')
      assert.ok(links.some(x=>x.text.includes('注册开通')&&x.url.includes('/owner/register')))
      assert.ok(links.some(x=>x.text.includes('加入已有机构')&&x.url.includes('/saas/join')))
      assert.ok(links.some(x=>x.text.includes('患者')&&x.url.includes('5191')))
      assert.equal(details.text.includes('运动评估登录'),false,'Separate login switcher must be removed')
    }
    if(label==='patient-first-invite'){
      // Current H5 intentionally hides the editable tenant ID for an invited
      // patient. An invalid synthetic invitation in this static test must
      // fail closed; a real binding requires backend preview and OTP.
      let guard
      for(let i=0;i<50;i++){
        guard=await js('({text:document.body.innerText,fields:document.querySelectorAll("input").length,disabled:Array.from(document.querySelectorAll("button,uni-button")).filter(b=>b.innerText.includes("获取验证码")||b.innerText.includes("核验身份")).every(b=>b.disabled||b.hasAttribute("disabled")||b.getAttribute("aria-disabled")==="true"),count:Array.from(document.querySelectorAll("button,uni-button")).filter(b=>b.innerText.includes("获取验证码")||b.innerText.includes("核验身份")).length})')
        if(guard?.text?.includes('邀请已失效')&&guard.disabled&&guard.count===2)break
        await sleep(100)
      }
      assert.equal(guard?.fields,2,'Invitation must not expose an editable institution ID')
      assert.ok(guard?.text?.includes('所属机构：')&&guard.text.includes('邀请已失效'))
      assert.equal(guard?.count,2)
      assert.equal(guard?.disabled,true,'Unverified invitation must not allow OTP/login')
    }
    // Vue transition effects initially slide the login form outside of the
    // viewport. Capture only after animation settles; assert the result is
    // actually visible, not just text present in a hidden/offscreen DOM.
    await sleep(1300)
    if(label==='core-login'||label==='core-assessment-bookmark'){
      const rect=await js('(()=>{const r=document.querySelector(".auth-panel").getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height}})()')
      assert.ok(rect.width>=290&&rect.height>=150&&rect.bottom>40&&rect.top<viewport.height&&rect.right>0&&rect.left<viewport.width,
        'Login panel is offscreen or invisible: '+JSON.stringify(rect))
    }
    if(evidence) {
      mkdirSync(evidence,{recursive:true})
      const png=(await cd('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).data
      writeFileSync(join(evidence,label+'.png'),Buffer.from(png,'base64'))
    }
    return {rendered:true,expected:expected.length,fragmentScrub:fragmentScrub||undefined,
      screenshot:evidence?label+'.png':undefined}
  }finally {
    try{socket?.close()}catch{}
    try{child.kill('SIGTERM')}catch{}
    await sleep(350)
    try{rmSync(profile,{recursive:true,force:true,maxRetries:12,retryDelay:100})}catch(error){
      // A chromium cache writer can race shutdown. Never hide the real
      // browser assertion behind a disposable profile cleanup error.
      console.warn('Ephemeral Chrome profile cleanup deferred',error.code)
    }
  }
}

test('candidate Core, Owner and patient H5 render and remain navigable', {timeout:160000},async()=>{
  assert.ok(existsSync(chrome))
  assert.ok(patient&&existsSync(join(patient,'index.html')),'Compiled HEP H5 path required')
  const core=await server(join(root,'yudao-ui/yudao-ui-admin-vue3-app/dist-internal'))
  const owner=await server(join(root,'desktop/license-control/console'),true)
  const hep=await server(resolve(patient))
  try {
    const results={}
    results.core=await snapshot('core-login',core.base+'/login',
      ['机构员工登录','注册开通','加入已有机构','患者家庭训练入口'])
    results.assessment=await snapshot('core-assessment-bookmark',
      core.base+'/login?entry=assessment',['登录后返回原运动评估页面'])
    results.owner=await snapshot('owner-register',owner.base+'/owner/register',
      ['个人工作室','申请开通康复工作室','负责人自助激活'])
    results.patient=await snapshot('patient-first-invite',
      hep.base+'/#/pages/access/index?tenant=101&invite='+('A'.repeat(43)),
      ['患者家庭训练','已收到一次性家庭训练邀请','获取验证码'],
      {width:420,height:900},true)
    results.returning=await snapshot('patient-return',
      hep.base+'/#/pages/access/index',
      ['患者家庭训练','患者登录，返回今日训练'],{width:420,height:900})
    console.log('ENTRY_UI_BROWSER_CHECKS',JSON.stringify(results))
  }finally {
    await hep.stop();await core.stop();await owner.stop()
  }
})
