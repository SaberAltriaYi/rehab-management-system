package cn.iocoder.yudao.module.rehab.service.assessment;

import cn.iocoder.yudao.framework.common.exception.ServiceException;
import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import java.time.LocalDate;
import java.util.*;

/** Versioned input allowlist and server-authoritative snapshot. No remote record IDs accepted. */
final class ScoliosisPrognosisSnapshot {
    private static final Set<String> CONTEXT = keys("birthDate","birthDateSource","birthDateConfirmed",
            "onsetType","etiology","onsetDate","sanders","triradiate","growthNote","menarcheNote","psseNote");
    private static final Set<String> INPUT = keys("naturalBaseline","baselineRisser","preBrace","inBrace",
            "cycleBaseline","terminalMeasurement","braceUse","braceId","fittingId","braceType","braceMadeDate",
            "braceFitDate","braceWearHours","braceAdherenceNote","braceComparable","cycleComparable","terminalComparable",
            "cycleStart","cycleEnd","stage","endConfirmed","goal","cycleNote");
    private static final Set<String> MEASURE = keys("state","value","date","method","source","braceState",
            "sameCurveConfirmed","untreatedConfirmed","upper","lower","outOfBraceHours","system");
    private static Set<String> keys(String... names){return new HashSet<>(Arrays.asList(names));}
    private static Map<String,Object> object(Object x){
        if(!(x instanceof Map))throw invalid("预后模块必须为对象");
        Map<String,Object> m=new LinkedHashMap<>();
        ((Map<?,?>)x).forEach((k,v)->{if(!(k instanceof String))throw invalid("字段名无效");m.put((String)k,v);});
        return m;
    }
    private static Map<String,Object> select(Object x,Set<String> allowed){
        Map<String,Object> m=object(x); if(!allowed.containsAll(m.keySet()))throw invalid("预后模块包含不支持的字段或记录引用");
        return m;
    }
    private static ServiceException invalid(String text){return new ServiceException(400,text);}
    static Map<String,Object> parse(Object x){
        if(x instanceof Map)return object(x);
        try{return object(JsonUtils.parseObject(String.valueOf(x),Map.class));}
        catch(RuntimeException ex){throw invalid("侧弯数据格式无效");}
    }
    static boolean v2(Map<?,?> x){return "scoliosis-v2".equals(x.get("schemaVersion"));}
    static boolean isV2Json(String x){return x!=null&&!x.isEmpty()&&v2(parse(x));}
    private static void enumValue(Map<String,Object> m,String k,String... choices){
        Object x=m.get(k);if(x!=null&&!"".equals(x)&&!Arrays.asList(choices).contains(x))throw invalid("预后字段取值无效："+k);
    }
    private static void bounded(Map<String,Object> m,String k,int max){
        Object x=m.get(k);if(x!=null&&ScoliosisPrognosisV1.number(x,max)==null)throw invalid("预后数值范围无效："+k);
    }
    private static void dateValue(Map<String,Object> m,String k,LocalDate max){
        Object x=m.get(k);
        if(x==null||"".equals(x))return;
        LocalDate d=ScoliosisPrognosisV1.date(x);
        if(d==null||(max!=null&&d.isAfter(max)))throw invalid("预后日期无效或晚于本次评估："+k);
    }
    private static void scalars(Map<String,Object> m){
        for(Object v:m.values())if(v!=null&&!(v instanceof String)&&!(v instanceof Number)&&!(v instanceof Boolean))
            throw invalid("预后输入仅支持明确的结构化临床字段");
    }
    private static Map<String,Object> measurement(Object x,LocalDate asOf,boolean risser){
        Map<String,Object> m=select(x,MEASURE);scalars(m);
        enumValue(m,"state","unmeasured","insufficient","unreadable","measured");
        enumValue(m,"braceState","in","out","unknown");enumValue(m,"system","US","French","other","unknown");
        bounded(m,"value",risser?5:180);bounded(m,"outOfBraceHours",100000);dateValue(m,"date",asOf);
        if(m.get("value")!=null&&!"measured".equals(m.get("state")))throw invalid("非实测状态不能填数值");
        if(risser&&m.get("value")!=null&&ScoliosisPrognosisV1.number(m.get("value"),5).stripTrailingZeros().scale()>0)
            throw invalid("Risser征必须为整数级别");
        return m;
    }
    static Map<String,Object> enrich(Map<String,Object> data,LocalDate asOf,LocalDate knownBirth,
                                     Long assessmentId,Long episodeId) {
        if(asOf==null)throw invalid("缺少评估业务日期");
        if(!v2(data))throw invalid("预后记录版本无效");
        Map<String,Object> ctx=select(data.get("prognosisContext"),CONTEXT);
        scalars(ctx);dateValue(ctx,"birthDate",asOf);dateValue(ctx,"onsetDate",asOf);
        enumValue(ctx,"onsetType","infantile","JIS","AIS","adult","unknown");
        enumValue(ctx,"etiology","idiopathic","non_idiopathic","unknown");
        // A manually verified DOB is a snapshot, not a write to patient master data.
        LocalDate birthday=ScoliosisPrognosisV1.date(ctx.get("birthDate"));
        Map<String,Object> effective=new LinkedHashMap<>(ctx);
        if(!Boolean.TRUE.equals(ctx.get("birthDateConfirmed"))||ScoliosisPrognosisV1.s(ctx.get("birthDateSource")).isEmpty()
                ||(knownBirth!=null&&!knownBirth.equals(birthday)))effective.remove("birthDate");
        data.put("prognosisContext",ctx);
        data.remove("prognosisResult");data.remove("derived");
        if(!keys("schemaVersion","fields","palpation","measurements","curves","prognosisContext").containsAll(data.keySet()))
            throw invalid("侧弯V2包含未知顶层字段");
        if(!(data.get("curves") instanceof List))throw invalid("缺少弯段列表");
        List<Map<String,Object>> curves=new ArrayList<>();Set<String> ids=new HashSet<>();
        for(Object o:(List<?>)data.get("curves")){
            Map<String,Object> curve=object(o);
            curve.remove("prognosisResult");
            if(!keys("role","segment","convexity","upper","apex","lower","rotation","state","value","direction",
                    "date","method","source","comparable","comparisonNote","curveId","braceState","outOfBraceHours",
                    "prognosis").containsAll(curve.keySet()))throw invalid("侧弯弯段包含未知字段");
            if(curve.get("prognosis")!=null){
                String id=ScoliosisPrognosisV1.s(curve.get("curveId"));
                if(id.isEmpty()||!ids.add(id))throw invalid("弯曲标识缺失或重复");
                Map<String,Object> p=select(curve.get("prognosis"),INPUT);
                for(String k:Arrays.asList("naturalBaseline","baselineRisser","preBrace","inBrace","cycleBaseline","terminalMeasurement"))
                    if(p.get(k)!=null)p.put(k,measurement(p.get(k),asOf,"baselineRisser".equals(k)));
                if(p.get("goal")!=null){
                    Map<String,Object> g=select(p.get("goal"),keys("threshold","operator","date","condition","treatmentScenario"));
                    scalars(g);bounded(g,"threshold",180);enumValue(g,"operator","lt","lte");enumValue(g,"condition","out");
                    dateValue(g,"date",null);p.put("goal",g);
                }
                Map<String,Object> scalarInput=new LinkedHashMap<>(p);
                for(String k:Arrays.asList("naturalBaseline","baselineRisser","preBrace","inBrace","cycleBaseline","terminalMeasurement","goal"))scalarInput.remove(k);
                scalars(scalarInput);
                for(String k:Arrays.asList("cycleStart","cycleEnd","braceMadeDate","braceFitDate"))dateValue(p,k,asOf);
                enumValue(p,"stage","ongoing","ended","followup","unknown");enumValue(p,"braceUse","yes","no","unknown");
                bounded(p,"braceWearHours",24);bounded(curve,"outOfBraceHours",100000);bounded(curve,"value",180);
                enumValue(curve,"braceState","in","out","unknown");dateValue(curve,"date",asOf);
                curve.put("prognosis",p);
                // No arbitrary clinical conclusions, foreign IDs or caller-supplied probabilities.
                Map<String,Object> result=ScoliosisPrognosisV1.calculate(effective,curve,asOf);
                result.put("assessmentId",assessmentId);result.put("episodeId",episodeId);result.put("curveId",id);
                result.put("asOf",asOf.toString());result.put("inputMode","manual_verified_transcription");
                curve.put("prognosisResult",result);
            }
            curves.add(curve);
        }
        data.put("curves",curves);return data;
    }
}
