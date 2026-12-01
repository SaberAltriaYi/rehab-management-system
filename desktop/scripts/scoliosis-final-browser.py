"""Real therapist UI: draft, first evaluation, plan, training, dated follow-up.
Only called by disposable health-report API fixture. All identities synthetic.
"""
import asyncio, importlib.util, json, os, subprocess, tempfile, datetime
from pathlib import Path
from urllib.request import urlopen
import websockets

spec=importlib.util.spec_from_file_location("first_use",Path(__file__).with_name("therapist-first-use-browser.py"))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
spec=importlib.util.spec_from_file_location("health_qa",Path(__file__).with_name("health-report-api-qa.py"))
q=importlib.util.module_from_spec(spec);spec.loader.exec_module(q)
DEST=m.DEST
NAME="SYNTHETIC_SCOLIOSIS_BROWSER_FINAL"
TODAY=datetime.date.today()
FIRST=(TODAY-datetime.timedelta(days=1)).isoformat()
NEXT=TODAY.isoformat()

async def field(c,label,scope=None):
    expr="(()=>{const roots="+(f"[...document.querySelectorAll({json.dumps(scope)})]" if scope else "[document]")+";return roots.flatMap(r=>[...r.querySelectorAll('.el-form-item')]).filter(x=>x.getBoundingClientRect().width>0&&x.querySelector('.el-form-item__label')?.textContent.trim()==="+json.dumps(label,ensure_ascii=False)+").map((x,i)=>{x.dataset.qaField='true';return true}).length})()"
    await c.js("document.querySelectorAll('[data-qa-field]').forEach(x=>delete x.dataset.qaField)")
    count=await c.js(expr)
    assert count==1, (label,scope,count)

async def fill(c,label,value,scope=None):
    await field(c,label,scope)
    await m.fill(c,'[data-qa-field] input,[data-qa-field] textarea',str(value))

async def choose(c,label,value,scope=None):
    await field(c,label,scope)
    # Wait for previous dropdown's leave animation; target the currently
    # expanded control's own listbox, not a stale teleported option.
    await asyncio.sleep(.35)
    await m.wait(c,"![...document.querySelectorAll('.el-loading-mask')].some(x=>x.getBoundingClientRect().width>0&&getComputedStyle(x).display!=='none'&&getComputedStyle(x).visibility!=='hidden')","loading masks settled")
    # Use the scoped actual DOM control, not a coordinate that can hit
    # a sticky header or a neighbouring select during scroll.
    await m.wait(c,"(()=>{const x=document.querySelector('[data-qa-field] .el-select__wrapper');if(!x||x.getBoundingClientRect().width===0)return false;x.scrollIntoView({block:'center',behavior:'instant'});if(!x.querySelector('[aria-expanded=true]'))x.click();return true})()","click "+label)
    await m.wait(c,"!!document.querySelector('[data-qa-field] [aria-expanded=true]')","expanded "+label)
    await m.wait(c,"(()=>{const x=document.querySelector('[data-qa-field] [aria-expanded=true]');const list=document.getElementById(x?.getAttribute('aria-controls'));const item=[...(list?.querySelectorAll('[role=option],.el-select-dropdown__item')||[])].find(v=>v.textContent.trim()==="+json.dumps(value,ensure_ascii=False)+"&&v.getBoundingClientRect().width>0);if(!item)return false;item.scrollIntoView({block:'nearest'});item.click();return true})()","option "+label+" "+value)
    await m.wait(c,"document.querySelector('[data-qa-field] .el-select__wrapper')?.innerText.includes("+json.dumps(value,ensure_ascii=False)+")","selected "+label+" "+value)
    await asyncio.sleep(.2)
    print("PASS scoped selection "+str(scope)+" "+label+" "+value,flush=True)

async def date(c,label,value,scope=None):
    await field(c,label,scope)
    await c.js("document.querySelector('[data-qa-field] input').focus();document.querySelector('[data-qa-field] input').select()")
    await c.call("Input.insertText",{"text":value})
    for action in ("keyDown","keyUp"):
        await c.call("Input.dispatchKeyEvent",{"type":action,"key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13})
    await c.js("document.querySelector('[data-qa-field] input').blur()")
    await asyncio.sleep(.2)
    assert (await c.js("document.querySelector('[data-qa-field] input').value"))==value,(label,value)

async def tag_groups(c):
    await m.wait_for(c,"冠状面弯曲及复评对照")
    await c.js("""(()=>{const groups=[...document.querySelectorAll('.border.p-12px')];let a=0,b=0;
    for(const el of groups){if(el.querySelector('b'))el.dataset.qaMeasurement=String(a++);
    else if([...el.querySelectorAll('.el-form-item__label')].some(l=>l.textContent.trim()==='Cobb 测量状态'))el.dataset.qaCurve=String(b++);}return [a,b]})()""")

async def curve(c,i,segment,side,value,day,comparison="未确认"):
    scope=f'[data-qa-curve="{i}"]'
    await fill(c,"弯段（使用前次相同标识）",segment,scope)
    await choose(c,"凸侧",side,scope)
    for k,v in zip(("上端椎","顶椎／椎间盘","下端椎"),("T5","T8","T11") if i==0 else ("T12","L2","L4")):
        await fill(c,k,v,scope)
    await choose(c,"Cobb 测量状态","实测",scope)
    await fill(c,"Cobb（°）",value,scope)
    await date(c,"测量日期",day,scope)
    await fill(c,"方法、体位、支具条件","SYNTHETIC standing PA",scope)
    await fill(c,"影像来源／缺项原因","SYNTHETIC QA 图像来源",scope)
    if comparison!="未确认":
        await choose(c,"可比性（人工确认）",comparison,scope)
        await fill(c,"端椎／体位／支具差异及不确定性","SYNTHETIC 不同支具条件" if comparison=="条件不同" else "SYNTHETIC 同测量条件",scope)

async def generate(c,aid):
    await m.click(c,"生成报告")
    await m.wait(c,"!!document.querySelector('.el-message-box__btns .el-button--primary')","report confirmation")
    await c.js("document.querySelector('.el-message-box__btns .el-button--primary').click()")
    await m.wait_for(c,"报告草稿已生成")
    rows=m.good("/rehab/report/page?pageNo=1&pageSize=10&assessmentId="+str(aid))["list"]
    m.check("browser-scoliosis-report-created",len(rows)==1 and rows[0]["reportStatus"]=="draft")
    return rows[0]["id"]

def approve_save(rid,name):
    for path in ("review","approve"):
        q.ok("/rehab/report/"+path,{"id":rid,"remark":"SYNTHETIC SOFTWARE QA"},token=q.A)
    html=q.ok("/rehab/report/preview?id="+str(rid))["html"]
    (DEST/(name+".html")).write_text(html)
    pdf=q.ok("/rehab/report/export-pdf?id="+str(rid),token=q.A,binary=True)
    docx=q.ok("/rehab/report/export-docx?id="+str(rid),token=q.A,binary=True)
    (DEST/(name+".pdf")).write_bytes(pdf);(DEST/(name+".docx")).write_bytes(docx)
    return q.hashlib.sha256(pdf).hexdigest()

def details(aid):
    d=m.good("/rehab/assessment/get?id="+str(aid))
    data=json.loads(next(r for r in d["moduleDataList"] if r["moduleType"]=="scoliosis")["dataJson"])
    return d["assessment"],data

async def click_row(c,number,action):
    await m.wait(c,"(()=>{const rows=[...document.querySelectorAll('.el-table__row')].filter(r=>r.getBoundingClientRect().width>0&&r.innerText.includes("+json.dumps(number)+"));const button=rows.flatMap(r=>[...r.querySelectorAll('button')]).find(b=>b.innerText.trim()==="+json.dumps(action,ensure_ascii=False)+"&&!b.disabled);if(!button)return false;button.scrollIntoView({block:'center'});button.click();return true})()","row "+number+" "+action)

def check_contrast(fg,bg,fallback,label):
    import re
    def rgba(value):
        nums=[float(v) for v in re.findall(r"[0-9.]+",value)]
        return nums[:3], nums[3] if len(nums)>3 else 1
    def lum(rgb):
        a=[v/255 for v in rgb]
        return sum(w*(v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4) for w,v in zip([.2126,.7152,.0722],a))
    f,_=rgba(fg); b,alpha=rgba(bg)
    if alpha==0:b,_=rgba(fallback)
    l=sorted([lum(f),lum(b)]);ratio=(l[1]+.05)/(l[0]+.05)
    assert ratio>=4.5,(label,fg,bg,fallback,ratio)
    print("PASS readable contrast",label,round(ratio,2),flush=True)

async def patient_reports(c,pid,rid,aid,date_value,values,name,repeat=False):
    row=m.good("/rehab/report/get?id="+str(rid))
    assert int(row["assessmentId"])==aid and int(row["patientId"])==pid
    await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid));await m.wait_for(c,NAME)
    await m.click(c,"报告记录","[role=tab]");await m.wait_for(c,row["reportNo"])
    await click_row(c,row["reportNo"],"预览")
    await m.wait(c,"!!document.querySelector('.el-dialog .preview-wrap')?.innerText.includes("+json.dumps(row["reportNo"])+")","report preview matched")
    preview=await c.js("document.querySelector('.el-dialog .preview-wrap').innerText")
    assert date_value in preview,(date_value,"missing from preview")
    assert all(str(x)+" / 实测" in preview for x in values),(name,"wrong visible Cobb values")
    label_name=name+("-reopened" if repeat else "")
    style=await c.js("(()=>{const x=document.querySelector('.el-dialog .preview-wrap'), y=x.querySelector('th')||x;return {color:getComputedStyle(y).color,background:getComputedStyle(y).backgroundColor,wrapBackground:getComputedStyle(x).backgroundColor}})()")
    check_contrast(style["color"],style["background"],style["wrapBackground"],label_name+" preview")
    await c.capture(DEST/(label_name+"-preview.png"))
    # Re-enter the patient's normal report list after preview, exercising reload
    # rather than relying on an implementation-specific modal icon.
    await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid))
    await m.wait_for(c,NAME)
    await m.click(c,"报告记录","[role=tab]")
    await m.wait_for(c,row["reportNo"])
    out=DEST/"therapist-downloads";out.mkdir(exist_ok=True)
    await c.call("Browser.setDownloadBehavior",{"behavior":"allow","downloadPath":str(out)})
    for ext,label in [("docx","导出DOCX"),("pdf","导出PDF")]:
        old=set(out.glob("*."+ext));await click_row(c,row["reportNo"],label)
        for _ in range(160):
            new=set(out.glob("*."+ext))-old
            if len(new)==1:
                file=next(iter(new))
                if not list(out.glob("*.crdownload")) and file.stat().st_size>0:break
            await asyncio.sleep(.25)
        else:raise AssertionError("therapist download did not finish "+row["reportNo"]+" "+ext)
        target=out/(label_name+"."+ext)
        file.rename(target)
        assert q.hashlib.sha256(target.read_bytes()).hexdigest()==q.hashlib.sha256((DEST/(name+"."+ext)).read_bytes()).hexdigest(),(name,ext,"approved file bytes differ")
    return {k:row.get(k) for k in ("id","assessmentId","patientId","episodeId","reportNo","reportVersion","reportStatus")}

async def main():
    assert m.BASE.startswith("https://127.0.0.1:") and DEST.is_absolute()
    DEST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="scoliosis-final-chrome-") as tmp:
        profile=Path(tmp)/"profile";profile.mkdir(mode=0o700)
        chrome=subprocess.Popen([str(m.CHROME),"--headless=new","--no-first-run","--disable-extensions","--disable-background-networking","--no-proxy-server","--ignore-certificate-errors","--remote-debugging-port=0","--remote-allow-origins=*","--user-data-dir="+str(profile),"--window-size=1440,1000","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if (profile/"DevToolsActivePort").exists():break
                await asyncio.sleep(.1)
            port=int((profile/"DevToolsActivePort").read_text().splitlines()[0])
            with urlopen(f"http://127.0.0.1:{port}/json/list") as f:page=next(p for p in json.load(f) if p.get("type")=="page")
            async with websockets.connect(page["webSocketDebuggerUrl"],max_size=16*1024*1024) as ws:
                c=m.CDP(ws);await c.call("Page.enable");await c.call("Runtime.enable")
                await c.call("Emulation.setDeviceMetricsOverride",{"width":1440,"height":1000,"deviceScaleFactor":1,"mobile":False})
                await c.navigate(m.BASE+"/login");await m.wait(c,"location.pathname==='/login'&&!!document.body","login")
                await c.js("(()=>{const values="+json.dumps({"ACCESS_TOKEN":m.TOKEN,"tenantId":1})+";for(const [key,value] of Object.entries(values))localStorage.setItem(key,JSON.stringify({c:Date.now(),e:4102444800000,v:JSON.stringify(value)}));return true})()")
                # New synthetic case created through normal patient intake.
                pid,eid=q.create_patient(NAME,13)
                receipt={"patientId":pid,"episodeId":eid,"therapistId":990010,"firstDate":FIRST,"followupDate":NEXT}
                def save(): (DEST/"result.json").write_text(json.dumps(receipt,ensure_ascii=False,indent=2))
                save()
                await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid))
                await m.wait_for(c,"保存本次健康档案")
                await m.click(c,"脊柱侧弯矫正",".el-checkbox")
                await m.fill_label(c,"首要诉求","SYNTHETIC scoliosis")
                await m.click(c,"保存本次健康档案")
                await m.wait_for(c,"健康档案已保存")
                await m.click(c,"开始侧弯专项评估")
                await m.path(c,"/rehab/assessment/create")
                await tag_groups(c)
                await date(c,"评估日期",FIRST)
                await m.fill_label(c,"影像日期、来源、体位、支具条件及比例核实","资料不足，待补")
                await m.click(c,"保存草稿")
                await m.wait(c,"/^\\/rehab\\/assessment\\/edit\\/\\d+$/.test(location.pathname)","scoliosis draft route")
                aid=int(await c.js("location.pathname.split('/').pop()"))
                a,d=details(aid)
                m.check("browser-scoliosis-draft-no-image",a["status"]=="draft" and int(a["patientId"])==pid and int(a["episodeId"])==eid and all(v["value"] is None for v in d["curves"]))
                receipt.update(firstAssessmentId=aid,draftSaved=True);save()
                await c.capture(DEST/"01-draft.png")
                await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid))
                await m.wait_for(c,NAME)
                await m.click(c,"评估记录","[role=tab]")
                await m.wait_for(c,a["assessmentNo"])
                await click_row(c,a["assessmentNo"],"详情")
                await m.path(c,"/rehab/assessment/detail/"+str(aid))
                await m.wait_for(c,a["assessmentNo"])
                await m.click(c,"编辑")
                await m.path(c,"/rehab/assessment/edit/"+str(aid))
                await tag_groups(c)
                await m.wait(c,"[...document.querySelectorAll('textarea')].some(x=>x.value==='资料不足，待补')","draft text restored")
                receipt["draftReopenedFromPatient"]=True;save()
                await m.fill_label(c,"影像日期、来源、体位、支具条件及比例核实","SYNTHETIC 已核对测试资料")
                await curve(c,0,"胸段","右",24,FIRST)
                await curve(c,1,"腰段","左",15,FIRST)
                scope='[data-qa-measurement="0"]'
                await choose(c,"状态","实测",scope)
                await fill(c,"数值",0,scope)
                await date(c,"日期",FIRST,scope)
                await fill(c,"方法与条件","SYNTHETIC 前屈",scope)
                await fill(c,"来源／缺项原因","SYNTHETIC",scope)
                await choose(c,"状态","不可判读",'[data-qa-measurement="1"]')
                await c.capture(DEST/"02-first-measurement.png")
                await m.click(c,"保存并返回")
                try:
                    await m.path(c,"/rehab/assessment/detail/"+str(aid))
                except Exception:
                    diagnostic=await c.js("({path:location.pathname,notices:[...document.querySelectorAll('.el-message,.el-form-item__error,.el-message-box')].map(x=>x.innerText),groups:[...document.querySelectorAll('[data-qa-curve],[data-qa-measurement]')].map(g=>({curve:g.dataset.qaCurve,measurement:g.dataset.qaMeasurement,fields:[...g.querySelectorAll('.el-form-item')].map(f=>({label:f.querySelector('.el-form-item__label')?.innerText,value:f.querySelector('input,textarea')?.value,select:f.querySelector('.el-select__wrapper')?.innerText}))}))})")
                    a2,d2=details(aid)
                    receipt.update(saveDiagnostic=diagnostic,actualSavedStatus=a2["status"],actualSavedCurves=d2["curves"]);save()
                    await c.capture(DEST/"save-failed.png")
                    raise
                a,d=details(aid)
                m.check("browser-first-identity-status",a["status"]=="completed" and int(a["patientId"])==pid and int(a["episodeId"])==eid)
                m.check("browser-first-zero-distinct",d["measurements"]["atrThoracic"]["value"]==0 and d["measurements"]["atrThoracolumbar"]["state"]=="unreadable" and d["measurements"]["atrThoracolumbar"]["value"] is None and d["measurements"]["atrLumbar"]["state"]=="unmeasured")
                m.check("browser-first-two-curves",[v["value"] for v in d["curves"][:2]]==[24,15])
                first_data=json.dumps(d,sort_keys=True,ensure_ascii=False)
                rid=await generate(c,aid)
                digest=approve_save(rid,"adolescent_scoliosis")
                q.ok("/rehab/report/lock",{"id":rid,"reason":"SYNTHETIC QA"},token=q.A)
                receipt.update(firstReportId=rid,firstPdfSha256=digest,firstCompleted=True);save()
                if os.environ.get("REHAB_SCOLIOSIS_CROSSDAY_ONLY")=="1":
                    receipt["firstReport"]=await patient_reports(c,pid,rid,aid,FIRST,[24,15],"adolescent_scoliosis");save()
                    await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid));await m.wait_for(c,NAME)
                else:
                    await m.click(c,"创建计划")
                    await m.path(c,"/rehab/plan/create")
                    await m.wait_for(c,a["assessmentNo"])
                    await m.fill_label(c,"计划名称","SYNTHETIC scoliosis plan")
                    await m.click(c,"保存")
                    await m.wait(c,"/^\\/rehab\\/plan\\/detail\\/\\d+$/.test(location.pathname)","scoliosis plan")
                    plan=int(await c.js("location.pathname.split('/').pop()"))
                    pd=m.good("/rehab/plan/get?id="+str(plan))
                    m.check("browser-scoliosis-plan-association",int(pd["sourceAssessmentId"])==aid and int(pd["patientId"])==pid and int(pd["episodeId"])==eid)
                    await m.click(c,"新增任务");await m.fill_label(c,"任务名称","SYNTHETIC scoliosis training")
                    await m.click(c,"保存",".el-dialog button");await m.wait_for(c,"SYNTHETIC scoliosis training")
                    await m.click(c,"记录本次训练");await m.fill_label(c,"患者当次反馈","SYNTHETIC scoliosis feedback")
                    await m.wait(c,"!!document.querySelector('.el-dialog .el-table .el-select__wrapper')","training status")
                    await c.js("document.querySelector('.el-dialog .el-table .el-select__wrapper').click()")
                    await m.click(c,"完成","[role=option],.el-select-dropdown__item")
                    await m.click(c,"保存",".el-dialog button");await m.wait_for(c,"本次训练已记录")
                    await c.navigate(m.BASE+"/rehab/patient/detail/"+str(pid));await m.wait_for(c,NAME)
                    await m.click(c,"训练与打卡记录","[role=tab]");await m.wait_for(c,"SYNTHETIC scoliosis feedback")
                    await c.capture(DEST/"03-training-readback.png")
                    receipt.update(planId=plan,trainingReadback=True);save()
                await m.click(c,"健康档案","[role=tab]")
                await m.click(c,"开始侧弯专项评估");await m.path(c,"/rehab/assessment/create");await tag_groups(c)
                await date(c,"评估日期",NEXT)
                await m.click(c,"读取同一患者前次已完成记录")
                await m.wait_for(c,"前次评估："+FIRST)
                await curve(c,0,"胸段","右",23,NEXT,"条件可比")
                await curve(c,1,"腰段","左",14,NEXT,"条件不同")
                await m.wait_for(c,"24°");await m.wait_for(c,"15°")
                await c.js("document.querySelector('[data-qa-curve=\"0\"] .scoliosis-previous-comparison')?.scrollIntoView({block:'center'})")
                styles=await c.js("[...document.querySelectorAll('.scoliosis-previous-comparison')].map(x=>({text:x.innerText,color:getComputedStyle(x).color,background:getComputedStyle(x).backgroundColor}))")
                assert len(styles)>=2 and "24°" in styles[0]["text"] and "15°" in styles[1]["text"],styles
                for st in styles:check_contrast(st["color"],st["background"],"rgb(0,0,0)","prior curve")
                (DEST/"comparison-contrast.json").write_text(json.dumps(styles,ensure_ascii=False,indent=2))
                await c.capture(DEST/"04-comparison.png")
                await m.click(c,"保存并返回")
                await m.wait(c,"/^\\/rehab\\/assessment\\/detail\\/\\d+$/.test(location.pathname)","followup detail")
                follow=int(await c.js("location.pathname.split('/').pop()"))
                fa,fd=details(follow)
                m.check("browser-followup-associations",follow!=aid and int(fa["patientId"])==pid and int(fa["episodeId"])==eid and fa["status"]=="completed")
                def day(v):return "-".join(str(x).zfill(2) for x in v[:3]) if isinstance(v,list) else str(v)
                m.check("browser-cross-calendar-day",day(a["assessmentDate"])==FIRST and day(fa["assessmentDate"])==NEXT)
                m.check("browser-followup-comparability",[v["comparable"] for v in fd["curves"][:2]]==["条件可比","条件不同"])
                m.check("browser-followup-two-curves",[v["value"] for v in fd["curves"][:2]]==[23,14])
                follow_report=await generate(c,follow)
                approve_save(follow_report,"adolescent_scoliosis_retest")
                before=q.ok("/rehab/report/export-pdf?id="+str(rid),token=q.A,binary=True)
                m.check("browser-first-locked-report-immutable",q.hashlib.sha256(before).hexdigest()==digest and json.dumps(details(aid)[1],sort_keys=True,ensure_ascii=False)==first_data)
                receipt.update(followupAssessmentId=follow,followupReportId=follow_report,samePatientEpisode=True,crossDate=True,lockedFirstUnchanged=True);save()
                if os.environ.get("REHAB_SCOLIOSIS_CROSSDAY_ONLY")=="1":
                    receipt["followupReport"]=await patient_reports(c,pid,follow_report,follow,NEXT,[23,14],"adolescent_scoliosis_retest");save()
                    old=await patient_reports(c,pid,rid,aid,FIRST,[24,15],"adolescent_scoliosis",repeat=True)
                    m.check("browser-locked-first-version-unchanged",old==receipt["firstReport"])
                    receipt["therapistDownloadsAndOldReportVerified"]=True;save()
                print("PASS full scoliosis browser path",flush=True)
        finally:
            chrome.terminate()
            try:chrome.wait(timeout=6)
            except subprocess.TimeoutExpired:chrome.kill();chrome.wait()

if __name__=="__main__":asyncio.run(main())
