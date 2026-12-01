package cn.iocoder.yudao.module.rehab.service.report;

import java.io.*;
import java.util.*;
import java.math.BigInteger;
import java.awt.Color;
import org.apache.poi.xwpf.usermodel.*;
import org.openxmlformats.schemas.wordprocessingml.x2006.main.*;
import org.apache.pdfbox.pdmodel.*;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDFont;

/** Versioned, shared table model for new reports only. Existing stored reports are not rewritten. */
public final class RehabReportTableLayout {
    public static final String VERSION = "clinical-table-v3";
    public static boolean supports(Map<String,Object> p){return Arrays.asList("clinical-table-v1","clinical-table-v2",VERSION).contains(p.get("layoutVersion"));}
    private static boolean current(Map<String,Object> p){return Arrays.asList("clinical-table-v2",VERSION).contains(p.get("layoutVersion"));}
    private static boolean compact(Map<String,Object> p){return VERSION.equals(p.get("layoutVersion"));}
    private static final String NOTICE = "原始资料整理版：未完成临床证据审核、冲突确认与治疗师结论，不可直接作为专业评估终稿。";
    private static final String MISSING = "未记录";
    private static final Map<String,String> NAMES = names(
            "static","静态体态","body_comp","身体成分","nasm","NASM-CES","sfma","SFMA",
            "fms","FMS","ybt","YBT","opencap","运动学评估","observation","人工观察",
            "scoliosis","青少年脊柱侧弯专项","outcome_scale","结局量表","comprehensive","综合评估",
            "patientNo","患者编号","name","姓名","gender","性别","birthday","出生日期","age","年龄",
            "heightCm","身高 (cm)","weightKg","体重 (kg)","bmi","BMI","dominantSide","优势侧",
            "sportType","运动项目","schoolOrCompany","学校／单位","chiefComplaint","主诉",
            "painArea","疼痛部位","painScore","疼痛评分","medicalHistory","疾病史","injuryHistory","伤病史",
            "trainingHistory","运动史","episodeNo","疗程编号","episodeType","疗程类型","startDate","开始日期",
            "assessmentNo","评估编号","assessmentType","评估类型","assessmentDate","评估日期",
            "assessorName","评估人","locationType","地点","chiefFocus","首要诉求","redFlagNotes","安全记录",
            "sourceSummary","资料来源","rawInputStatus","原始资料状态","moduleStatus","模块状态","sourceType","来源类型",
            "version","记录版本","state","状态","value","数值","direction","方向","date","日期","method","方法／条件",
            "source","来源","note","备注","left","左","right","右","score","评分",
            "visit","来访情况","birthAge","出生日期／实足年龄","heightHistory","身高变化","menarche","初潮情况",
            "history","相关病史","management","既往管理／支具","postures","日常姿势","pain","疼痛",
            "breathing","呼吸模式","expansion","胸廓扩张","forwardBend","前屈体表表现",
            "imaging","影像资料","stableVertebra","稳定椎","pelvicReference","骨盆测量基准","schroth","施罗斯人工分型",
            "riskFactor","恶化因子人工核对","findings","原始发现","disposition","处置记录（待复核）","pending","待补资料",
            "goals","诉求","primaryGoal","首要诉求","activityGoal","活动目标","parentGoal","家长关注点",
            "heightDate","身高测量日期","scenes","日常场景","sceneDetail","具体动作","sceneDuration","症状出现时间",
            "reportState","报告与影像状态","reportNote","资料要点","firstClass","首课安排","stageGoal","阶段目标",
            "nextStep","限制与下一步","current","当前评分","worst","近一周最重评分","unscored","本次未评分",
            "region","区域","side","侧别","duration","持续时间","trigger","诱发动作","affectedActivity","受影响活动",
            "visit_date","接诊日期","episode_id","疗程编号","payload","接诊补充资料");
    private static Map<String,String> names(String... pairs) {
        Map<String,String> m=new LinkedHashMap<>(); for(int i=0;i<pairs.length;i+=2)m.put(pairs[i],pairs[i+1]); return m;
    }
    private static Map<?,?> map(Object o){return o instanceof Map?(Map<?,?>)o:Collections.emptyMap();}
    private static List<?> list(Object o){return o instanceof List?(List<?>)o:Collections.emptyList();}
    private static String val(Object o){if(o==null||String.valueOf(o).trim().isEmpty())return MISSING;
        if(o instanceof Boolean)return (Boolean)o?"是":"否";
        String s=String.valueOf(o);
        return names("unmeasured","未测","insufficient","资料不足","unreadable","不可判读","measured","实测","unknown","未确认","completed","已完成","partial","部分完成","not_started","未开始","manual","人工记录","upload","上传资料").getOrDefault(s,s);
    }
    private static String v(Map<?,?> m,String k){return val(m.get(k));}
    private static String label(Object k){return NAMES.getOrDefault(String.valueOf(k),String.valueOf(k));}
    public static final class Table {
        public final String title; public final String[] head; public final List<String[]> rows=new ArrayList<>();
        Table(String t,String... h){title=t;head=h;}
        void add(String... row){if(row.length!=head.length)throw new IllegalArgumentException("列数不一致");rows.add(row);}
    }
    private static void flatten(Table t,String path,Object o){
        if(o instanceof Map){for(Map.Entry<?,?> e:map(o).entrySet())flatten(t,path.isEmpty()?label(e.getKey()):path+" / "+label(e.getKey()),e.getValue());}
        else if(path.endsWith("日期") && o instanceof List && list(o).size()==3 && list(o).stream().allMatch(v->v instanceof Number)){
            try{List<?> d=list(o);t.add(path,java.time.LocalDate.of(((Number)d.get(0)).intValue(),((Number)d.get(1)).intValue(),((Number)d.get(2)).intValue()).toString());}
            catch(java.time.DateTimeException ex){t.add(path,val(o));}
        }
        else if(path.endsWith("日期") && o instanceof Number && ((Number)o).longValue()>100000000000L){
            t.add(path,java.time.Instant.ofEpochMilli(((Number)o).longValue()).atZone(java.time.ZoneOffset.UTC).toLocalDate().toString());
        }
        else if(o instanceof List){int i=0;for(Object e:list(o))flatten(t,path+" "+(++i),e);}
        else if(o!=null&&!String.valueOf(o).trim().isEmpty())t.add(path,val(o));
    }
    private static Table fields(String title,Object o){Table t=new Table(title,"项目","记录");flatten(t,"",o);if(t.rows.isEmpty())t.add("本章",MISSING);return t;}
    private static String title(Map<String,Object> p){
        String type=String.valueOf(map(p.get("assessment")).get("assessmentType"));
        return names("static_assessment","静态体态评估","body_composition","身体成分评估","nasm_ces","NASM-CES 评估",
                "sfma","SFMA 评估","fms","FMS 评估","ybt","YBT 评估","opencap","运动学评估","observation_only","人工观察评估",
                "adolescent_scoliosis","青少年脊柱侧弯专项评估","comprehensive_assessment","运动康复综合评估")
                .getOrDefault(type,"运动康复评估")+"报告";
    }
    private static boolean teal(Map<String,Object> p){return "adolescent_scoliosis".equals(map(p.get("assessment")).get("assessmentType"));}
    private static String line(Map<String,Object> p){return "报告编号："+val(p.get("reportNo"))+"    生成时间："+val(p.get("generatedAt"));}
    public static List<Table> tables(Map<String,Object> p){
        List<Table> out=new ArrayList<>();
        out.add(fields("基本信息与生长发育",p.get("patient")));
        out.add(fields("疗程与评估资料",p.get("episode")));
        out.add(fields("本次评估与测量条件",p.get("assessment")));
        if(p.get("healthIntake")!=null){
            Map<?,?> intake=map(p.get("healthIntake"));Map<String,Object> display=new LinkedHashMap<>();
            display.put("visit_date",intake.get("visit_date"));display.put("payload",intake.get("payload"));
            out.add(fields("评估时引用的健康档案",display));
        }
        else {Table t=new Table("健康档案来源","项目","记录");t.add("时点快照","未关联接诊记录；旧评估可能使用生成时主档案");out.add(t);}
        for(Map.Entry<?,?> entry:map(p.get("rawModules")).entrySet()){
            String key=String.valueOf(entry.getKey());Map<?,?> module=map(entry.getValue()),data=map(module.get("rawData"));
            Table source=new Table(label(key)+" · 资料来源","状态","来源类型","记录版本");source.add(v(module,"moduleStatus"),v(module,"sourceType"),v(module,"version"));out.add(source);
            if("scoliosis".equals(key)){scoliosis(out,data,compact(p));}
            else if("fms".equals(key)){fms(out,data);}
            else if("ybt".equals(key)){ybt(out,data);}
            else if("sfma".equals(key)){sfma(out,data);}
            else if("static".equals(key)){posture(out,data);}
            else if("nasm".equals(key)){nasm(out,data);}
            else if("comprehensive".equals(key)){
                Map<Object,Object> rest=new LinkedHashMap<>();data.forEach((k,v)->{if(!"modules".equals(k))rest.put(k,v);});
                if(compact(p)){
                    Object selection=rest.remove("selectedModules");
                    if(selection instanceof List&&!list(selection).isEmpty()){
                        List<String> labels=new ArrayList<>();
                        for(Object item:list(selection))labels.add(names("static_assessment","静态体态","fms","FMS","ybt","YBT","sfma","SFMA","body_composition","身体成分","nasm_ces","NASM-CES","observation_only","人工观察","opencap","运动学评估","adolescent_scoliosis","青少年侧弯专项").getOrDefault(val(item),val(item)));
                        rest.put("本次选用模块",String.join("、",labels));
                    }else if(selection!=null)rest.put("selectedModules",selection);
                }
                out.add(fields("综合评估 · 本次记录",rest));
            }
            else out.add(fields(label(key)+" · 实测及原始记录",data));
        }
        if(map(p.get("rawModules")).isEmpty()){Table t=new Table("评估结果","项目","记录");t.add("有效记录","未提供评估模块");out.add(t);}
        return out;
    }
    private static void scoliosis(List<Table> out,Map<?,?> d,boolean compact){
        out.add(fields("侧弯专项 · 观察与来源",d.get("fields")));
        Table palp=new Table("分区触诊","区域","侧别","记录");
        for(Object o:list(d.get("palpation"))){Map<?,?> m=map(o);palp.add(v(m,"region"),v(m,"side"),v(m,"note"));}out.add(palp);
        Map<String,String> measure=names("atrThoracic","胸段 ATR (°)","atrThoracolumbar","胸腰段 ATR (°)","atrLumbar","腰段 ATR (°)",
                "csvl","C7–CSVL (mm)","pelvicAngle","骨盆倾斜 (°)","iliacHeight","髂嵴高差 (mm)","risser","Risser 征 (级)",
                "t2t5","T2–T5 (°)","t5t12","T5–T12 (°)","t10l2","T10–L2 (°)","t12s1","T12–S1 (°)","sva","C7 SVA (cm)","tpa","TPA (°)");
        Table t=new Table("分节段测量","项目／单位","状态","数值","方向","日期","方法／来源");
        for(Map.Entry<?,?> e:map(d.get("measurements")).entrySet()){Map<?,?> m=map(e.getValue());t.add(measure.getOrDefault(String.valueOf(e.getKey()),String.valueOf(e.getKey())),v(m,"state"),v(m,"value"),v(m,"direction"),v(m,"date"),v(m,"method")+" / "+v(m,"source"));}out.add(t);
        Table curves=new Table("影像 · 冠状面弯曲","弯曲／弯段","凸侧","上端椎","顶椎","下端椎","Cobb (°)／状态");
        Table evidence=new Table("影像测量条件及复评可比性","弯段","日期","方法／来源","旋转／方向","可比性／备注");
        for(Object o:list(d.get("curves"))){Map<?,?> m=map(o);String seg=v(m,"role")+" / "+v(m,"segment");curves.add(seg,v(m,"convexity"),v(m,"upper"),v(m,"apex"),v(m,"lower"),v(m,"value")+" / "+v(m,"state"));evidence.add(seg,v(m,"date"),v(m,"method")+" / "+v(m,"source"),v(m,"rotation")+" / "+v(m,"direction"),v(m,"comparable")+" / "+v(m,"comparisonNote"));}out.add(curves);out.add(evidence);
        Map<Object,Object> remaining=new LinkedHashMap<>();d.forEach((k,v)->{if(!Arrays.asList("fields","palpation","measurements","curves").contains(k))remaining.put(k,v);});
        // Version is retained in the immutable raw snapshot, not a patient-facing result.
        if(compact)remaining.remove("schemaVersion");
        if(!remaining.isEmpty())out.add(fields("补充原始记录",remaining));
    }
    private static void fms(List<Table> out,Map<?,?> d){
        Table t=new Table("FMS 动作评分","动作","左／整体","右","已记录评分","疼痛／清除测试","备注");
        for(Object o:list(d.get("items"))){Map<?,?> m=map(o);t.add(v(m,"name"),v(m,"leftScore"),v(m,"rightScore"),v(m,"score"),v(m,"pain")+" / "+v(m,"clearingTest"),v(m,"note"));}out.add(t);
        Map<Object,Object> rest=new LinkedHashMap<>();d.forEach((k,v)->{if(!"items".equals(k))rest.put(k,v);});out.add(fields("FMS 汇总原始记录",rest));
    }
    private static boolean recorded(Object o){return o!=null&&!String.valueOf(o).trim().isEmpty();}
    private static Map<Object,Object> remaining(Map<?,?> d,String... keys){
        Map<Object,Object> r=new LinkedHashMap<>();d.forEach((k,v)->{if(!Arrays.asList(keys).contains(k))r.put(k,v);});return r;
    }
    private static void sfma(List<Table> out,Map<?,?> d){
        Table top=new Table("SFMA 顶层模式","测试项目","侧别","结果","疼痛／活动度","观察及备注");
        for(Map.Entry<?,?> e:map(d.get("top_tier")).entrySet()){
            Map<?,?> m=map(e.getValue());
            if(!recorded(m.get("classification"))&&!recorded(m.get("key_observation_note"))&&!recorded(m.get("clinician_note"))&&!recorded(m.get("rom_key_value"))&&!recorded(m.get("pain_vas"))&&!recorded(m.get("movement_quality_note")))continue;
            top.add(v(m,"test_name_zh"),v(m,"side"),v(m,"classification"),v(m,"pain_present")+" / "+v(m,"pain_vas")+" / "+v(m,"rom_key_value"),v(m,"movement_quality_note")+" / "+v(m,"key_observation_note")+" / "+v(m,"clinician_note"));
        }
        if(!top.rows.isEmpty())out.add(top);
        Table breaks=new Table("SFMA 分解检查","模式","状态","发现／ROM","方法／日期／来源","备注");
        for(Map.Entry<?,?> e:map(d.get("breakouts")).entrySet()){
            Map<?,?> m=map(e.getValue());if("not_started".equals(m.get("status"))&&!recorded(m.get("findings")))continue;
            breaks.add(String.valueOf(e.getKey()),v(m,"status"),v(m,"findings")+" / "+v(m,"rom_key_values"),v(m,"method")+" / "+v(m,"date")+" / "+v(m,"source_id"),v(m,"clinician_note")+" / "+v(m,"stop_reason"));
        }
        if(!breaks.rows.isEmpty())out.add(breaks);
        Map<?,?> book=map(d.get("book_protocol"));
        Table steps=new Table("SFMA 原书分解步骤","流程／检查","状态","整体结果／值","左结果／值","右结果／值","备注");
        for(Object w:map(book.get("workflows")).values()){
            Map<?,?> workflow=map(w);
            for(Object step:list(workflow.get("steps"))){Map<?,?> m=map(step);if("pending".equals(m.get("status")))continue;
                steps.add(v(workflow,"workflow_name_zh")+" / "+v(m,"test_code"),Boolean.TRUE.equals(workflow.get("review_required"))?"历史／待复核":v(m,"status"),v(m,"classification")+" / "+v(m,"value"),v(m,"left_classification")+" / "+v(m,"left_value"),v(m,"right_classification")+" / "+v(m,"right_value"),v(m,"note"));
            }
        }
        if(!steps.rows.isEmpty())out.add(steps);
        Map<Object,Object> details=remaining(d,"top_tier","breakouts","book_protocol","summary","risk_precheck","breakout_recommendations");
        // Dedicated legacy pathways carry actual values as well as initialized placeholders.
        // Keep the persisted payload intact; only display entered findings and actual measurements.
        Object entered=sfmaEntered(details,false);
        out.add(fields("SFMA 补充原始记录（未评分不代表正常）",entered));
    }
    private static Object sfmaEntered(Object o,boolean parentMeasured){
        if(o instanceof Map){
            Map<?,?> m=map(o);
            boolean measured=parentMeasured||Arrays.asList("completed","partial","in_progress","stopped_due_to_pain").contains(m.get("breakout_status"))||recorded(m.get("classification"));
            measured=measured||m.entrySet().stream().anyMatch(e->(String.valueOf(e.getKey()).endsWith("_result")||String.valueOf(e.getKey()).endsWith("_quality")||String.valueOf(e.getKey()).endsWith("_rom_key"))&&recorded(e.getValue()));
            Map<Object,Object> r=new LinkedHashMap<>();
            for(Map.Entry<?,?> e:m.entrySet()){
                String k=String.valueOf(e.getKey());Object v=e.getValue();
                if(k.endsWith("_top_tier")||Arrays.asList("test_code","test_name_zh","node_code","node_name_zh","purpose","instructions","clinical_notes","result_type","next_step_rules","stop_if_pain","review_priority","needs_manual_review","needs_breakout_suggestion","breakout_reason_text","flow_recommendation_text","breakout_preliminary_direction","summary").contains(k))continue;
                if((!measured&&Boolean.FALSE.equals(v))||"not_started".equals(v)||"pending".equals(v))continue;
                Object cleaned=sfmaEntered(v,measured);
                if(cleaned!=null)r.put(e.getKey(),cleaned);
            }
            return r.isEmpty()?null:r;
        }
        if(o instanceof List){List<Object> r=new ArrayList<>();for(Object item:list(o)){Object v=sfmaEntered(item,parentMeasured);if(v!=null)r.add(v);}return r.isEmpty()?null:r;}
        return recorded(o)?o:null;
    }
    private static void posture(List<Table> out,Map<?,?> d){
        Map<String,String> views=names("posterior_view","后面观","lateral_view","侧面观","anterior_view","正面观");
        Map<String,String> labels=names("ear_height","耳部水平","shoulder_height","肩线高低","scapula_adduction_abduction","肩胛内收／外展","scapula_inferior_angle","肩胛下角高低","pelvic_rotation","骨盆朝向");
        views.forEach((key,name)->{
            Map<?,?> view=map(d.get(key)),left=map(view.get("left")),right=map(view.get("right")),mid=map(view.get("midline"));
            Set<Object> fields=new LinkedHashSet<>();fields.addAll(left.keySet());fields.addAll(right.keySet());fields.addAll(mid.keySet());
            Table t=new Table(name,"观察项目","左侧","右侧","整体／补充");
            for(Object k:fields){if(!recorded(left.get(k))&&!recorded(right.get(k))&&!recorded(mid.get(k)))continue;
                t.add(labels.getOrDefault(String.valueOf(k),String.valueOf(k)),val(left.get(k)),val(right.get(k)),val(mid.get(k)));}
            if(!t.rows.isEmpty())out.add(t);
        });
        out.add(fields("静态体态 · 条件与补充",remaining(d,"posterior_view","lateral_view","anterior_view")));
    }
    private static void nasmRows(Table t,String path,Object o){
        Map<?,?> m=map(o);
        if(m.containsKey("left")||m.containsKey("right")||m.containsKey("present")){
            if(recorded(m.get("left"))||recorded(m.get("right"))||recorded(m.get("present"))||recorded(m.get("overall"))||recorded(m.get("note")))
                t.add(path,v(m,"left"),v(m,"right"),v(m,"present")+" / "+v(m,"overall"),v(m,"note"));
        }else for(Map.Entry<?,?> e:m.entrySet())if(e.getValue() instanceof Map)nasmRows(t,path.isEmpty()?String.valueOf(e.getKey()):path+" / "+e.getKey(),e.getValue());
    }
    private static void nasm(List<Table> out,Map<?,?> d){
        Table t=new Table("NASM-CES 动作观察","动作／观察面／检查点","左","右","整体","备注");
        nasmRows(t,"过渡动作",d.get("transition_assessments"));nasmRows(t,"动态动作",d.get("dynamic_assessments"));
        if(!t.rows.isEmpty())out.add(t);
        Table trials=new Table("戴维斯测试","试次","距离 (cm)","时间 (s)","次数","备注");
        for(Object o:list(map(d.get("upper_extremity_davies_test")).get("trials"))){Map<?,?> m=map(o);if(recorded(m.get("repetition_count"))||recorded(m.get("repetition_quality_note")))trials.add(v(m,"trial_no"),v(m,"point_distance_cm"),v(m,"duration_sec"),v(m,"repetition_count"),v(m,"repetition_quality_note"));}
        if(!trials.rows.isEmpty())out.add(trials);
        Map<?,?> ref=map(d.get("source_transfer"));
        if(!ref.isEmpty()){
            Table source=new Table("SFMA 原始观察引用（非诊断）","来源评估","评估日期","动作","侧别","分类","原始观察");
            for(Object o:list(ref.get("findings"))){Map<?,?> f=map(o);source.add(v(ref,"source_assessment_no"),v(ref,"source_date"),v(f,"movement"),v(f,"side"),v(f,"classification"),v(f,"observation"));}
            if(!source.rows.isEmpty())out.add(source);
            out.add(fields("来源版本",remaining(ref,"findings","transfer_key")));
        }
        Map<?,?> follow=map(d.get("clinical_followup"));
        if(!follow.isEmpty()){
            Table review=new Table("治疗师复核与训练重点","项目","记录");
            review.add("观察到的代偿",v(follow,"observed_compensation"));
            review.add("待核实假设",v(follow,"hypothesis_to_check"));
            review.add("补充检查",v(follow,"supplemental_exam"));
            review.add("确认的训练重点",v(follow,"confirmed_training_focus"));
            out.add(review);
        }
        out.add(fields("NASM-CES · 测试条件与补充原始记录",remaining(d,"ces_summary","action_summaries","risk_precheck","summary","source_transfer","clinical_followup")));
    }
    private static void ybt(List<Table> out,Map<?,?> d){
        for(String region:Arrays.asList("lowerQuarter","upperQuarter")){Map<?,?> m=map(d.get(region));if(m.isEmpty())continue;
            String name="lowerQuarter".equals(region)?"YBT 下肢":"YBT 上肢";
            if(Boolean.FALSE.equals(m.get("enabled")))continue;
            Table t=new Table(name+" · 方向距离","方向","左记录距离 (cm)","右记录距离 (cm)","左试次 (cm)","右试次 (cm)");
            for(Object o:list(m.get("directions"))){Map<?,?> a=map(o);t.add(v(a,"name"),v(a,"left"),v(a,"right"),v(a,"leftTrials"),v(a,"rightTrials"));}out.add(t);
            Map<?,?> length=map(m.get("limbLength")),result=map(m.get("result"));
            Table summary=new Table(name+" · 肢长及已有计算结果","指标","左","右／整体");
            summary.add("肢长 (cm)",v(length,"left"),v(length,"right"));summary.add("综合得分 (%)",v(result,"leftCompositePercent"),v(result,"rightCompositePercent"));summary.add("最大不对称 (cm)","",v(result,"maxAsymmetryCm"));out.add(summary);
            Map<Object,Object> rest=new LinkedHashMap<>();m.forEach((k,v)->{if(!"directions".equals(k))rest.put(k,v);});out.add(fields(name+" · 测量及汇总",rest));
        }
    }
    private static String esc(String s){return s.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;").replace("\"","&quot;");}
    private static final String PRINT_V2="@media print {body{margin:0;max-width:none}h1{margin:0 0 8px}h2{margin:9px 0 4px}table{margin-bottom:7px}th,td{padding:4px;line-height:1.35}thead{break-after:avoid}tr{break-inside:avoid}tbody tr:nth-last-child(2){break-after:avoid}p{orphans:2;widows:2;margin:5px 0}figure{break-inside:avoid}}";
    public static String html(Map<String,Object> p){
        String border=teal(p)?"609597":"F79646", fill=teal(p)?"D9E9EA":"FEF4EC";
        StringBuilder h=new StringBuilder("<!DOCTYPE html><html lang='zh-CN'><head><meta charset='utf-8'><style>@page{size:A4;margin:17mm}body{font-family:'Noto Sans CJK SC','Microsoft YaHei',sans-serif;color:#243239;font-size:11pt;max-width:176mm;margin:20px auto}h1{font-size:21pt}h2{font-size:13pt;break-after:avoid;margin:20px 0 6px}table{width:100%;border-collapse:collapse;table-layout:fixed;margin-bottom:12px}th,td{border:0.6pt solid #"+border+";padding:6px;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#"+fill+";text-align:left}thead{display:table-header-group}tr{break-inside:auto}p{line-height:1.5}</style></head><body>");
        if(current(p))h.insert(h.indexOf("</style>"),PRINT_V2+"figure{margin:12px 0;text-align:center}figure img{max-width:100%;max-height:150mm;object-fit:contain}figcaption{font-size:10pt;margin:4px}");
        if(compact(p))h.insert(h.indexOf("</style>"),"@media print {h2{margin:7px 0 3px}table{margin-bottom:5px}th,td{padding:3px 5px;line-height:1.3}p{margin:4px 0}}");
        if(String.valueOf(p.get("dataOrigin")).toLowerCase(Locale.ROOT).contains("synthetic"))h.append("<p style='color:#C00000'><strong>【模拟数据／非临床用途】本报告仅供软件验收。</strong></p>");
        h.append("<h1>").append(esc(title(p))).append("</h1><p>").append(esc(line(p))).append("</p><p>").append(NOTICE).append("</p>");
        for(Table t:tables(p)){h.append("<h2>").append(esc(t.title)).append("</h2><table><thead><tr>");for(String c:t.head)h.append("<th>").append(esc(c)).append("</th>");h.append("</tr></thead><tbody>");for(String[] row:t.rows){h.append("<tr>");for(String c:row)h.append("<td>").append(esc(c)).append("</td>");h.append("</tr>");}h.append("</tbody></table>");}
        if(current(p))for(Object item:list(p.get("renderFigures"))){Map<?,?> fig=map(item);String caption=esc(v(fig,"caption"));h.append("<figure><img alt=\"").append(caption).append("\" src=\"data:image/png;base64,").append(Base64.getEncoder().encodeToString((byte[])fig.get("bytes"))).append("\" style=\"max-width:100%;max-height:150mm\"><figcaption>").append(caption).append("</figcaption></figure>");}
        return h.append("</body></html>").toString();
    }
    private static void para(XWPFParagraph p,String s,int size,boolean bold,String color){XWPFRun r=p.createRun();r.setFontFamily("Noto Sans CJK SC");r.setFontSize(size);r.setBold(bold);if(color!=null)r.setColor(color);String[] lines=s.split("\\r?\\n",-1);for(int i=0;i<lines.length;i++){if(i>0)r.addBreak();r.setText(lines[i]);}}
    public static void docx(Map<String,Object> p,File target)throws IOException{
        String border=teal(p)?"609597":"F79646",fill=teal(p)?"D9E9EA":"FEF4EC";
        try(XWPFDocument d=new XWPFDocument();OutputStream os=new FileOutputStream(target)){
            CTSectPr sec=d.getDocument().getBody().addNewSectPr();CTPageSz sz=sec.addNewPgSz();sz.setW(BigInteger.valueOf(11906));sz.setH(BigInteger.valueOf(16838));
            CTPageMar mar=sec.addNewPgMar();mar.setLeft(BigInteger.valueOf(907));mar.setRight(BigInteger.valueOf(907));mar.setTop(BigInteger.valueOf(960));mar.setBottom(BigInteger.valueOf(960));
            if(current(p)){
                mar.setFooter(BigInteger.valueOf(480));
                XWPFParagraph footer=new org.apache.poi.xwpf.model.XWPFHeaderFooterPolicy(d,sec).createFooter(STHdrFtr.DEFAULT).createParagraph();
                footer.setAlignment(ParagraphAlignment.RIGHT);
                para(footer,"第 ",9,false,null);
                footer.getCTP().addNewFldSimple().setInstr("PAGE");
                para(footer," 页",9,false,null);
            }
            d.getProperties().getCoreProperties().setTitle(title(p));
            if(String.valueOf(p.get("dataOrigin")).toLowerCase(Locale.ROOT).contains("synthetic"))para(d.createParagraph(),"【模拟数据／非临床用途】本报告仅供软件验收。",10,true,"C00000");
            para(d.createParagraph(),title(p),22,true,"243239");para(d.createParagraph(),line(p),10,false,null);para(d.createParagraph(),NOTICE,10,false,null);
            for(Table t:tables(p)){XWPFParagraph heading=d.createParagraph();heading.getCTP().addNewPPr();heading.setKeepNext(true);para(heading,t.title,13,true,"243239");
                XWPFTable table=d.createTable(1,t.head.length);table.setWidth(10092);int padding=compact(p)?60:85;table.setCellMargins(padding,95,padding,95);
                CTTblGrid grid=table.getCTTbl().getTblGrid();
                if(grid==null)grid=table.getCTTbl().addNewTblGrid();
                while(grid.sizeOfGridColArray()>0)grid.removeGridCol(0);
                for(int i=0;i<t.head.length;i++)grid.addNewGridCol().setW(BigInteger.valueOf(10092/t.head.length));
                CTTblPr tableProps=table.getCTTbl().getTblPr();
                CTTblLayoutType layout=tableProps.isSetTblLayout()?tableProps.getTblLayout():tableProps.addNewTblLayout();
                layout.setType(STTblLayoutType.FIXED);
                table.setTopBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);table.setBottomBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);table.setLeftBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);table.setRightBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);table.setInsideHBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);table.setInsideVBorder(XWPFTable.XWPFBorderType.SINGLE,4,0,border);
                XWPFTableRow header=table.getRow(0);header.setRepeatHeader(true);row(header,t.head,true,fill);
                for(String[] values:t.rows)row(table.createRow(),values,false,fill);
            }
            if(current(p))for(Object item:list(p.get("renderFigures"))){
                Map<?,?> fig=map(item);byte[] bytes=(byte[])fig.get("bytes");
                java.awt.image.BufferedImage image=javax.imageio.ImageIO.read(new ByteArrayInputStream(bytes));
                if(image==null)throw new IOException("invalid report figure");
                double scale=Math.min(440.0/image.getWidth(),350.0/image.getHeight());
                XWPFParagraph picture=d.createParagraph();picture.getCTP().addNewPPr();picture.setKeepNext(true);picture.setAlignment(ParagraphAlignment.CENTER);
                try{picture.createRun().addPicture(new ByteArrayInputStream(bytes),Document.PICTURE_TYPE_PNG,"clinical-figure.png",org.apache.poi.util.Units.toEMU(image.getWidth()*scale),org.apache.poi.util.Units.toEMU(image.getHeight()*scale));}
                catch(org.apache.poi.openxml4j.exceptions.InvalidFormatException ex){throw new IOException("figure format",ex);}
                XWPFParagraph caption=d.createParagraph();caption.setAlignment(ParagraphAlignment.CENTER);para(caption,v(fig,"caption"),10,false,null);
            }
            d.write(os);
        }
    }
    private static void row(XWPFTableRow row,String[] a,boolean header,String fill){for(int i=0;i<a.length;i++){XWPFTableCell cell=row.getCell(i);if(header)cell.setColor(fill);cell.setWidth(String.valueOf(10092/a.length));para(cell.getParagraphs().get(0),a[i],10,header,null);}}
    public static void pdf(PDDocument doc,PDFont font,Map<String,Object> p)throws IOException{
        try(PdfPages pages=new PdfPages(doc,font,teal(p),compact(p))){pages.text(title(p),18);pages.text(line(p),9);if(String.valueOf(p.get("dataOrigin")).toLowerCase(Locale.ROOT).contains("synthetic"))pages.text("模拟数据／非临床用途：仅供软件验收",11);pages.text(NOTICE,10);for(Table t:tables(p))pages.table(t);if(current(p))for(Object item:list(p.get("renderFigures"))){Map<?,?> fig=map(item);pages.figure((byte[])fig.get("bytes"),v(fig,"caption"));}}
    }
    public static void motionPdf(PDDocument doc,PDFont font,Map<String,Object> p)throws IOException{
        try(PdfPages pages=new PdfPages(doc,font,false)){pages.text(val(p.get("title")),18);pages.text("评估编号："+val(p.get("assessment_ref"))+"    报告版本："+val(p.get("version_no")),10);
            for(Object section:list(p.get("sections"))){Map<?,?> s=map(section);Table t=new Table(v(s,"title"),"原始记录");for(Object value:list(s.get("lines")))t.add(val(value));pages.table(t);}
        }
    }
    private static final class PdfPages implements Closeable{
        final PDDocument doc;final PDFont font;final Color border,fill;PDPageContentStream stream;float y;int page;
        static final float M=48,W=PDRectangle.A4.getWidth()-96,H=PDRectangle.A4.getHeight();
        final int pad,gap;
        PdfPages(PDDocument d,PDFont f,boolean teal)throws IOException{this(d,f,teal,false);}
        PdfPages(PDDocument d,PDFont f,boolean teal,boolean compact)throws IOException{doc=d;font=f;pad=compact?8:12;gap=compact?8:12;border=Color.decode(teal?"#609597":"#F79646");fill=Color.decode(teal?"#D9E9EA":"#FEF4EC");next();}
        void next()throws IOException{if(stream!=null)stream.close();PDPage p=new PDPage(PDRectangle.A4);doc.addPage(p);stream=new PDPageContentStream(doc,p);y=H-M;page++;draw("第 "+page+" 页",9,M,25);}
        void draw(String s,float size,float x,float baseline)throws IOException{stream.beginText();stream.setNonStrokingColor(Color.decode("#243239"));stream.setFont(font,size);stream.newLineAtOffset(x,baseline);stream.showText(s);stream.endText();}
        List<String> wrap(String s,float size,float max)throws IOException{List<String> result=new ArrayList<>();StringBuilder b=new StringBuilder();float width=0;for(int i=0;i<s.length();){int cp=s.codePointAt(i);i+=Character.charCount(cp);if(cp=='\r')continue;if(cp=='\n'){result.add(b.toString());b.setLength(0);width=0;continue;}if(Character.isISOControl(cp))continue;String c=new String(Character.toChars(cp));float w;try{w=font.getStringWidth(c)*size/1000;}catch(IllegalArgumentException ex){c="?";w=font.getStringWidth(c)*size/1000;}if(width+w>max&&b.length()>0){result.add(b.toString());b.setLength(0);width=0;}b.append(c);width+=w;}result.add(b.toString());return result;}
        void text(String s,float size)throws IOException{for(String l:wrap(s,size,W)){if(y-size*1.5<M)next();draw(l,size,M,y-size);y-=size*1.5;}y-=4;}
        void figure(byte[] bytes,String caption)throws IOException{
            java.awt.image.BufferedImage image=javax.imageio.ImageIO.read(new ByteArrayInputStream(bytes));
            if(image==null)throw new IOException("invalid figure");
            float scale=Math.min(W/image.getWidth(),350f/image.getHeight());
            float w=image.getWidth()*scale,h=image.getHeight()*scale;
            if(y-M<h+wrap(caption,10,W).size()*15+20)next();
            stream.drawImage(org.apache.pdfbox.pdmodel.graphics.image.LosslessFactory.createFromImage(doc,image),M+(W-w)/2,y-h,w,h);
            y-=h+8;text(caption,10);
        }
        List<List<String>> cells(String[] row)throws IOException{List<List<String>> cells=new ArrayList<>();for(String c:row)cells.add(wrap(c,10,W/row.length-12));return cells;}
        int count(List<List<String>> cells){int n=1;for(List<String> a:cells)n=Math.max(n,a.size());return n;}
        void block(List<List<String>> cells,int start,int lines,boolean header)throws IOException{float cw=W/cells.size(),height=lines*14+pad;for(int i=0;i<cells.size();i++){float x=M+i*cw;if(header){stream.setNonStrokingColor(fill);stream.addRect(x,y-height,cw,height);stream.fill();}stream.setStrokingColor(border);stream.setLineWidth(.5f);stream.addRect(x,y-height,cw,height);stream.stroke();List<String> c=cells.get(i);for(int j=start;j<Math.min(c.size(),start+lines);j++)draw(c.get(j),10,x+6,y-10-pad/2-(j-start)*14);}y-=height;}
        void table(Table t)throws IOException{List<List<String>> head=cells(t.head);int hn=count(head);if(y-M<hn*14+65)next();text(t.title,13);block(head,0,hn,true);for(String[] r:t.rows){List<List<String>> c=cells(r);int n=count(c),offset=0;while(offset<n){int avail=(int)((y-M-pad)/14);if(avail<1){next();text(t.title+"（续）",12);block(head,0,hn,true);avail=(int)((y-M-pad)/14);}int chunk=Math.min(avail,n-offset);block(c,offset,chunk,false);offset+=chunk;}}y-=gap;}
        public void close()throws IOException{if(stream!=null)stream.close();}
    }
}
