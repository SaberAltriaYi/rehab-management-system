export const STATUS_TTL_MS=15000
const names={owner:'Owner 机构管理台',core:'Core 康复管理',hep:'HEP 家庭训练',motion:'Motion 运动评估'}
const modes={NORMAL:'正常（NORMAL）',FROZEN:'冻结（FROZEN）',DRAINING:'等待在途任务（DRAINING）',READY:'待确认恢复（READY）',RECOVERY:'恢复检查（RECOVERY）'}
const fmt=n=>Number.isSafeInteger(n)?new Date(n).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+' 北京时间':'尚无确认记录'
export function maintenancePresentation(view,last={},now=Date.now()){
  const fresh=view?.schema==='rehab.owner-maintenance-view/1'&&view.authenticated===true&&Number.isSafeInteger(view.observedAt)&&now>=view.observedAt-1000&&now-view.observedAt<=STATUS_TTL_MS
  const records=view?.records,target=records?.shared
  const consistent=fresh&&view.stable===true&&records?.consistent===true&&Boolean(target)
  const rows=Object.keys(names).map(service=>{
    const row=view?.services?.find(s=>s.service===service),state=row?.state
    const available=fresh&&row?.available===true
    const confirmed=Boolean(consistent&&available&&state?.trusted===true&&state.deployment===target.deployment&&state.mode===target.mode&&state.revision===target.revision&&state.digest===target.digest&&state.operationId===target.operationId)
    const previous=confirmed?{at:state.observedAt,mode:state.mode,revision:state.revision}:last[service]
    const build=row?.buildObservation
    return {service,name:names[service],expectedVersion:row?.expectedVersion??'候选发布包待核实',
      runtimeVersion:build?build.kind+'：'+build.id+'（核验于 '+fmt(build.observedAt)+'；非实时版本回报）':'运行版本待核实',
      mode:available&&state?modes[state.mode]??'未知':available?'状态协议待核实':'当前状态未知',
      confirmation:confirmed?'已确认':!available?'服务不可达 / 未取得当前回执':state?.trusted===false?'已返回受限状态，尚未确认':'回执不一致 / 尚未确认',
      latest:available&&state?fmt(state.observedAt):'未取得当前回执',
      lastConfirmed:previous?fmt(previous.at)+' · '+(modes[previous.mode]??previous.mode)+' · 版本 '+previous.revision:'尚无确认记录',
      previous,confirmed,available,state:available?state:null}
  })
  const count=rows.filter(r=>r.confirmed).length,all=Boolean(consistent&&count===4)
  const writable=Boolean(all&&target.mode==='NORMAL')
  const split=fresh&&records?.shared&&records?.authority&&!records.consistent
  const frozen=rows.every(row=>row.state?.mode==='FROZEN'&&row.state.trusted===false)
  const progress=!fresh?'服务不可达 / 回执已过期':split?'状态记录不一致，恢复受阻':all?'全部已确认':count>0?'部分服务已确认':consistent?'已受理，等待服务确认':'尚未取得一致记录'
  const message=writable?'已恢复正常 · 四端确认 NORMAL（当前读回，不是写入授权）':split&&frozen?'认证已通过，状态记录尚未一致，业务继续冻结':split?'认证已通过，状态记录尚未一致；不得认定业务可写':all?'全部已确认，当前仍受限；请勿提交业务写入':'尚未确认可以写入；请刷新状态，不要重复签署'
  return {progress,message,count,writable,rows,last:Object.fromEntries(rows.filter(r=>r.previous).map(r=>[r.service,r.previous])),
    operation:target?'操作 '+target.operationId+' · 维护版本 '+target.revision+' · 共享 '+target.mode+' / 独立权威 '+(records?.authority?.mode??'未知'):'操作标识待核实',staff:view?.staff??null}
}
