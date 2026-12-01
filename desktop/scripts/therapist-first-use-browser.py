#!/usr/bin/env python3
"""Disposable localhost-only therapist browser and real API acceptance.

Run exclusively through test-runtime-e2e-ephemeral.sh --therapist-first-use.
No real accounts, live application data, role changes or clinical signing.
"""
import asyncio
import uuid
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
import ssl
import subprocess
import tempfile
from pathlib import Path
from urllib.request import Request, build_opener, HTTPSHandler, ProxyHandler, urlopen
from urllib.error import HTTPError
import websockets
_spec = importlib.util.spec_from_file_location("browser_visual_smoke", Path(__file__).with_name("browser-visual-smoke.py"))
_browser = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_browser)
CDP, CHROME, BASE, TOKEN, DEST, wait_for = (_browser.CDP, _browser.CHROME, _browser.BASE, _browser.TOKEN, _browser.DEST, _browser.wait_for)

ADMIN = os.environ.get("REHAB_QA_ADMIN_TOKEN", "")
PEER = os.environ.get("REHAB_QA_PEER_TOKEN", "")
CROSS = os.environ.get("REHAB_QA_CROSS_TOKEN", "")
RESTRICTED = os.environ.get("REHAB_QA_RESTRICTED_TOKEN", "")
CA = os.environ.get("REHAB_QA_CA", "")
NAME = "SYNTHETIC_FIRST_USE_PATIENT"
PLAN = "SYNTHETIC_FIRST_USE_PLAN"
TASK = "SYNTHETIC_FIRST_USE_TASK"

def api(path, token=TOKEN, body=None, tenant=1):
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=ssl.create_default_context(cafile=CA)))
    req = Request(BASE + "/admin-api" + path, headers={"tenant-id":str(tenant), "Authorization":"Bearer "+token,
                  "Content-Type":"application/json"}, data=None if body is None else json.dumps(body).encode())
    try:
        with opener.open(req, timeout=20) as r:
            return json.load(r)
    except HTTPError as e:
        return {"code": e.code}

def good(path, token=TOKEN, body=None):
    r = api(path, token, body)
    assert r.get("code")==0, path.split("?")[0] + " code=" + str(r.get("code"))
    return r.get("data")

def check(name, condition):
    if not condition:
        raise AssertionError(name)
    print("PASS "+name, flush=True)

async def wait(c, expr, label, seconds=25):
    for _ in range(seconds*4):
        if await c.js(expr): return
        await asyncio.sleep(.25)
    raise AssertionError("browser timeout "+label)

async def click(c, text, selector="button"):
    q=json.dumps(text,ensure_ascii=False)
    s=json.dumps(selector)
    expr=f"""(()=>{{const el=[...document.querySelectorAll({s})].find(x=>x.getBoundingClientRect().width>0&&!x.disabled&&x.innerText.trim()==={q});if(!el)return false;el.scrollIntoView({{block:'center'}});el.click();return true;}})()"""
    await wait(c,expr,"click "+text)

async def fill(c, selector, value):
    s=json.dumps(selector); v=json.dumps(value,ensure_ascii=False)
    await wait(c,f"""(()=>{{const el=[...document.querySelectorAll({s})].find(x=>x.getBoundingClientRect().width>0&&!x.disabled);if(!el)return false;el.focus();const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,{v});el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));el.blur();return true;}})()""","field "+selector)

async def fill_label(c,label,value):
    s=json.dumps(label,ensure_ascii=False); v=json.dumps(value,ensure_ascii=False)
    await wait(c,f"""(()=>{{const row=[...document.querySelectorAll('.el-form-item')].find(x=>x.querySelector('.el-form-item__label')?.textContent.trim()==={s}&&x.getBoundingClientRect().width>0);const el=row?.querySelector('input,textarea');if(!el||el.disabled)return false;el.focus();const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,{v});el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));el.blur();return true;}})()""","field "+label)

async def select(c, label, option):
    s=json.dumps(label,ensure_ascii=False)
    await wait(c,"![...document.querySelectorAll('.el-loading-mask')].some(x=>x.getBoundingClientRect().width>0&&getComputedStyle(x).display!=='none'&&getComputedStyle(x).visibility!=='hidden')","loading masks settled")
    expr=f"""(()=>{{const row=[...document.querySelectorAll('.el-form-item')].find(x=>x.querySelector('.el-form-item__label')?.textContent.trim()==={s}&&x.getBoundingClientRect().width>0);const el=row?.querySelector('.el-select__wrapper,.el-input__wrapper');if(!el)return null;el.scrollIntoView({{block:'center'}});const r=el.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];}})()"""
    coords=None
    for _ in range(80):
        coords=await c.js(expr)
        if coords: break
        await asyncio.sleep(.25)
    assert coords, "select control missing "+label
    x,y=coords
    await c.call("Input.dispatchMouseEvent",{"type":"mousePressed","x":x,"y":y,"button":"left","clickCount":1})
    await c.call("Input.dispatchMouseEvent",{"type":"mouseReleased","x":x,"y":y,"button":"left","clickCount":1})
    await asyncio.sleep(.5)
    # Capture the actual menu if available; no credentials or real patient data.
    print("SELECT_DIAGNOSTIC "+json.dumps(await c.js("({expanded:[...document.querySelectorAll('[aria-expanded=true]')].map(e=>e.getAttribute('role')),options:[...document.querySelectorAll('[role=option],.el-select-dropdown__item')].filter(e=>e.getBoundingClientRect().width>0).map(e=>({label:e.innerText.trim().slice(0,80),role:e.getAttribute('role')}))})"),ensure_ascii=False),flush=True)
    await c.capture(DEST/"assessment-type-menu.png")
    await click(c,option,"[role=option],.el-select-dropdown__item")

async def path(c,p):
    await wait(c,"location.pathname==="+json.dumps(p),"route "+p)

async def main():
    assert BASE.startswith("https://127.0.0.1:") and BASE.rsplit(":",1)[1].isdigit()
    assert len(TOKEN)>16 and len(ADMIN)>16 and CA and CHROME.is_file()
    assert all(len(t)>16 for t in [PEER,CROSS,RESTRICTED])
    assert DEST.is_absolute() and "validation-evidence" in DEST.parts and not any(DEST.iterdir())
    # Real server-issued test tokens from the existing isolated fixture.
    roles=good("/system/auth/get-permission-info").get("roles",[])
    check("ordinary-therapist-not-admin", "rehab_therapist" in roles and "super_admin" not in roles and "tenant_admin" not in roles)
    check("assigned-synthetic-patient-readable", good("/rehab/patient/get?id=990101")["patient"]["id"]==990101)
    check("unassigned-synthetic-patient-denied",api("/rehab/patient/get?id=990102").get("code")!=0)
    retry={"name":"SYNTHETIC_RETRY_INTAKE","initEpisode":True,"selfResponsible":True,"createRequestId":str(uuid.uuid4())}
    with ThreadPoolExecutor(max_workers=2) as pool:
        first,second=list(pool.map(lambda _:good("/rehab/patient/create",body=retry),range(2)))
    check("concurrent-replay-same-receipt",first["id"]==second["id"] and first["patientNo"]==second["patientNo"])
    retry_id=first["id"]
    check("conflicting-replay-denied",api("/rehab/patient/create",body={**retry,"name":"SYNTHETIC_CHANGED_INTENT"}).get("code")!=0)
    detail=good("/rehab/patient/get?id="+str(retry_id))
    check("retry-one-primary-assignment",len(detail["assignmentHistory"])==1 and int(detail["currentPrimaryAssignment"]["therapistUserId"])==990010)
    check("retry-one-patient",len(good("/rehab/patient/page?pageNo=1&pageSize=10&keyword=SYNTHETIC_RETRY_INTAKE",ADMIN)["list"])==1)
    check("retry-one-episode",len(good("/rehab/episode/page?pageNo=1&pageSize=10&patientId="+str(retry_id),ADMIN)["list"])==1)
    forbidden={"name":"SYNTHETIC_FORBIDDEN_INTAKE","initEpisode":True,"selfResponsible":True,"createRequestId":str(uuid.uuid4())}
    check("non-therapist-admin-cannot-self-assign",api("/rehab/patient/create",ADMIN,forbidden).get("code")!=0)
    check("no-create-permission-cannot-self-assign",api("/rehab/patient/create",RESTRICTED,forbidden).get("code")!=0)
    check("arbitrary-assignee-rejected",api("/rehab/patient/create",body={**forbidden,"currentTherapistUserId":990011}).get("code")!=0)
    check("no-forbidden-patient-created",len(good("/rehab/patient/page?pageNo=1&pageSize=10&keyword=SYNTHETIC_FORBIDDEN_INTAKE",ADMIN)["list"])==0)
    with tempfile.TemporaryDirectory(prefix="rehab-first-use-chrome-") as tmp:
        profile=Path(tmp)/"profile"
        profile.mkdir(mode=0o700)
        chrome=subprocess.Popen([str(CHROME),"--headless=new","--no-first-run","--disable-extensions","--disable-background-networking","--no-proxy-server","--ignore-certificate-errors","--remote-debugging-port=0","--remote-allow-origins=*","--user-data-dir="+str(profile),"--window-size=1440,1000","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            portfile=profile/"DevToolsActivePort"
            for _ in range(100):
                if portfile.exists(): break
                await asyncio.sleep(.1)
            port=int(portfile.read_text().splitlines()[0])
            with urlopen("http://127.0.0.1:"+str(port)+"/json/list",timeout=5) as r:
                page=next(p for p in json.load(r) if p.get("type")=="page")
            async with websockets.connect(page["webSocketDebuggerUrl"],max_size=16*1024*1024) as ws:
                c=CDP(ws)
                await c.call("Page.enable"); await c.call("Runtime.enable")
                await c.call("Emulation.setDeviceMetricsOverride",{"width":1440,"height":1000,"deviceScaleFactor":1,"mobile":False})
                await c.navigate(BASE+"/login")
                await wait(c,"location.pathname==='/login'&&!!document.body","login")
                # Existing isolated-browser contract, not a live login bypass:
                # token issued by real Core OAuth2 to the ordinary synthetic role.
                await c.js("(()=>{const values="+json.dumps({"ACCESS_TOKEN":TOKEN,"tenantId":1})+";for(const [key,value] of Object.entries(values))localStorage.setItem(key,JSON.stringify({c:Date.now(),e:4102444800000,v:JSON.stringify(value)}));return true})()")
                await c.navigate(BASE+"/rehab/patient")
                await wait_for(c,"SYNTHETIC_ALLOWED_1")
                await c.capture(DEST/"01-therapist-patient-list.png")
                can_create=await c.js("[...document.querySelectorAll('button')].some(x=>x.getBoundingClientRect().width>0&&x.innerText.includes('新建患者'))")
                check("therapist-create-button",can_create)
                if can_create:
                    await click(c,"新建患者")
                    await fill(c,'input[placeholder="请输入姓名"]',NAME)
                    await wait(c,"[...document.querySelectorAll('.el-checkbox')].some(x=>x.innerText.includes('由我负责')&&!x.querySelector('input').checked)","self-responsible default unchecked")
                    await click(c,"由我负责",".el-checkbox")
                    await wait(c,"[...document.querySelectorAll('.el-checkbox')].some(x=>x.innerText.includes('由我负责')&&x.querySelector('input').checked)","self-responsible checked")
                    await c.capture(DEST/"02-create-patient.png")
                    await click(c,"保存并查看档案")
                    for _ in range(25):
                        rows=good("/rehab/patient/page?pageNo=1&pageSize=10&keyword="+NAME,ADMIN)["list"]
                        if rows: break
                        await asyncio.sleep(.4)
                    check("one-patient-created",len(rows)==1 and rows[0]["name"]==NAME)
                    created=rows[0]["id"]
                    ep=good("/rehab/episode/page?pageNo=1&pageSize=10&patientId="+str(created),ADMIN)["list"]
                    check("one-initial-episode",len(ep)==1 and ep[0]["status"]=="active")
                    pid=created; eid=ep[0]["id"]
                    check("episode-owner",int(ep[0]["primaryTherapistUserId"])==990010)
                    detail=good("/rehab/patient/get?id="+str(pid))
                    check("patient-owner",int(detail["patient"]["currentTherapistUserId"])==990010)
                    assignment=detail["currentPrimaryAssignment"]
                    check("one-active-primary-with-audit",len(detail["assignmentHistory"])==1 and int(assignment["therapistUserId"])==990010 and int(assignment["assignedBy"])==990010)
                    check("peer-denied",api("/rehab/patient/get?id="+str(pid),PEER).get("code")!=0)
                    check("other-tenant-denied",api("/rehab/patient/get?id="+str(pid),CROSS,tenant=2).get("code")!=0)
                    check("peer-list-excludes",len(good("/rehab/patient/page?pageNo=1&pageSize=10&keyword="+NAME,PEER)["list"])==0)
                    await path(c,"/rehab/patient/detail/"+str(pid))
                    await wait_for(c,NAME)
                    await c.capture(DEST/"03-created-patient-detail.png")
                    if os.environ.get("REHAB_FULL_CLINICAL_BROWSER_QA") == "1":
                        await wait_for(c,"保存本次健康档案")
                        await fill_label(c,"首要诉求","SYNTHETIC browser health goal")
                        await click(c,"保存本次健康档案")
                        await wait_for(c,"健康档案已保存")
                        history=good("/rehab/patient/health-intake/get?patientId="+str(pid))["history"]
                        check("browser-health-save",len(history)==1 and history[0]["payload"]["primaryGoal"]=="SYNTHETIC browser health goal")
                        check("browser-health-null-score",history[0]["payload"]["pain"]["current"] is None)
                        await c.capture(DEST/"03c-health-save.png")
                    await c.navigate(BASE+"/rehab/patient")
                    await wait_for(c,NAME)
                    await c.capture(DEST/"03b-created-patient-list.png")
                    await c.navigate(BASE+"/rehab/patient/detail/"+str(pid))
                    print("PASS create-open-same-patient",flush=True)
                await wait_for(c,"患者详情")
                await click(c,"评估记录","[role=tab]")
                await click(c,"新建评估")
                await path(c,"/rehab/assessment/create")
                await wait_for(c,"评估表单")
                await wait_for(c,NAME)
                episode=good("/rehab/episode/get?id="+str(eid))
                await wait_for(c,episode["episodeNo"])
                await select(c,"评估类型","人工观察记录")
                await fill_label(c,"观察结论","Synthetic software acceptance only; no clinical recommendation.")
                await c.capture(DEST/"04-first-assessment-form.png")
                await click(c,"保存并返回")
                await wait(c,"/^\\/rehab\\/assessment\\/detail\\/\\d+$/.test(location.pathname)","assessment detail")
                aid=int(await c.js("location.pathname.split('/').pop()"))
                ad=good("/rehab/assessment/get?id="+str(aid))["assessment"]
                check("assessment-same-patient-episode-completed",int(ad["patientId"])==pid and int(ad["episodeId"])==eid and ad["status"]=="completed")
                await c.navigate(BASE+"/rehab/assessment/detail/"+str(aid))
                await wait_for(c,ad["assessmentNo"])
                await c.capture(DEST/"05-completed-assessment.png")
                if os.environ.get("REHAB_FULL_CLINICAL_BROWSER_QA") == "1":
                    await click(c,"生成报告")
                    await wait(c,"!!document.querySelector('.el-message-box__btns .el-button--primary')","report confirmation")
                    await c.js("document.querySelector('.el-message-box__btns .el-button--primary').click()")
                    await wait_for(c,"报告草稿已生成")
                    reports=good("/rehab/report/page?pageNo=1&pageSize=10&assessmentId="+str(aid))["list"]
                    check("browser-report-draft",len(reports)==1 and reports[0]["reportStatus"]=="draft")
                    await c.capture(DEST/"05b-report-generated.png")
                await click(c,"创建计划")
                await path(c,"/rehab/plan/create")
                await wait_for(c,ad["assessmentNo"])
                await wait_for(c,episode["episodeNo"])
                await fill_label(c,"计划名称",PLAN)
                await c.capture(DEST/"06-plan-from-assessment.png")
                await click(c,"保存")
                await wait(c,"/^\\/rehab\\/plan\\/detail\\/\\d+$/.test(location.pathname)","plan detail")
                planid=int(await c.js("location.pathname.split('/').pop()"))
                pd=good("/rehab/plan/get?id="+str(planid))
                check("plan-same-patient-episode-assessment",int(pd["patientId"])==pid and int(pd["episodeId"])==eid and int(pd["sourceAssessmentId"])==aid and pd["planName"]==PLAN)
                await wait_for(c,"新增任务")
                await click(c,"新增任务")
                await fill_label(c,"任务名称",TASK)
                await click(c,"保存",".el-dialog button")
                await wait_for(c,TASK)
                await c.navigate(BASE+"/rehab/plan/detail/"+str(planid))
                await wait_for(c,TASK)
                tasks=good("/rehab/task/page?pageNo=1&pageSize=10&planId="+str(planid))["list"]
                check("task-saved-and-reopened",len([t for t in tasks if t["taskName"]==TASK and int(t["planId"])==planid and int(t["patientId"])==pid and int(t["episodeId"])==eid])==1)
                await c.capture(DEST/"07-plan-task-readback.png")
                check("same-new-patient-strict",created==pid==int(ad["patientId"])==int(pd["patientId"]))
                task=next(t for t in tasks if t["taskName"]==TASK)
                if os.environ.get("REHAB_FULL_CLINICAL_BROWSER_QA") == "1":
                    await click(c,"记录本次训练")
                    await fill_label(c,"患者当次反馈","SYNTHETIC browser training feedback")
                    await wait(c,"!!document.querySelector('.el-dialog .el-table .el-select__wrapper')","training status selector")
                    await c.js("document.querySelector('.el-dialog .el-table .el-select__wrapper').click()")
                    await click(c,"完成","[role=option],.el-select-dropdown__item")
                    await click(c,"保存",".el-dialog button")
                    await wait_for(c,"本次训练已记录")
                    await c.navigate(BASE+"/rehab/patient/detail/"+str(pid))
                    await wait_for(c,NAME)
                    await click(c,"训练与打卡记录","[role=tab]")
                    await wait_for(c,"SYNTHETIC browser training feedback")
                    await c.capture(DEST/"07b-training-feedback.png")
                    check("browser-training-feedback-readback",True)
                await c.navigate(BASE+"/rehab/patient")
                await wait_for(c,NAME)
                await click(c,"新建患者")
                await fill(c,'input[placeholder="请输入姓名"]',"SYNTHETIC_UNASSIGNED_INTAKE")
                await wait(c,"[...document.querySelectorAll('.el-checkbox')].some(x=>x.innerText.includes('由我负责')&&!x.querySelector('input').checked)","unchecked preserved")
                await click(c,"保存并查看档案")
                await wait_for(c,"待分配主责")
                await c.capture(DEST/"08-unassigned-intake.png")
                unassigned=good("/rehab/patient/page?pageNo=1&pageSize=10&keyword=SYNTHETIC_UNASSIGNED_INTAKE",ADMIN)["list"]
                check("unchecked-keeps-existing-dispatch",len(unassigned)==1 and not unassigned[0].get("currentTherapistUserId") and api("/rehab/patient/get?id="+str(unassigned[0]["id"])).get("code")!=0)
                (DEST/"result.json").write_text(json.dumps({"fixture":"synthetic-only","therapistId":990010,"newPatientId":created,"assessmentPatientId":pid,"episodeId":eid,"assessmentId":aid,"planId":planid,"taskId":task["id"],"assignmentId":assignment["id"],"taskSaved":True,"sameNewPatient":True,"unassignedPatientId":unassigned[0]["id"]},indent=2))
                print("PASS isolated therapist browser assessment-plan-task chain",flush=True)
        finally:
            chrome.terminate()
            try: chrome.wait(timeout=6)
            except subprocess.TimeoutExpired: chrome.kill();chrome.wait(timeout=6)

if __name__=="__main__":
    asyncio.run(main())
