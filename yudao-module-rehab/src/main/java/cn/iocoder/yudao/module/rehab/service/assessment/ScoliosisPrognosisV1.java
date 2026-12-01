package cn.iocoder.yudao.module.rehab.service.assessment;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.time.Period;
import java.util.*;

/**
 * Descriptive arithmetic only. No validated individual probability is enabled.
 * Manual image transcriptions are not linked clinical records; require provenance
 * and explicit same-curve confirmation. Never infer conditions from free text.
 */
public final class ScoliosisPrognosisV1 {
    public static final String RULE = "scoliosis-prognosis-v1.0";
    public static final String EVIDENCE = "20261127-draft";
    private static final BigDecimal HUNDRED = BigDecimal.valueOf(100);
    private static final MathContext MC = MathContext.DECIMAL128;
    private ScoliosisPrognosisV1() {}

    static Map<?,?> map(Object x) { return x instanceof Map ? (Map<?,?>)x : Collections.emptyMap(); }
    static String s(Object x) { return x instanceof String ? ((String)x).trim() : ""; }
    static LocalDate date(Object x) {
        try { return LocalDate.parse(s(x)); } catch (RuntimeException ex) { return null; }
    }
    static BigDecimal number(Object x, int max) {
        if (!(x instanceof Number)) return null;
        try {
            BigDecimal v = new BigDecimal(x.toString());
            return v.signum() >= 0 && v.compareTo(BigDecimal.valueOf(max)) <= 0 ? v : null;
        } catch (RuntimeException ex) { return null; }
    }
    private static boolean yes(Object x) { return Boolean.TRUE.equals(x); }
    private static Map<String,Object> row(Object... kv) {
        Map<String,Object> m = new LinkedHashMap<>();
        for (int i=0;i<kv.length;i+=2) m.put((String)kv[i],kv[i+1]);
        return m;
    }
    private static Map<String,Object> missing(String status,String reason) {
        return row("status",status,"value",null,"reason",reason);
    }
    private static Map<String,Object> value(BigDecimal v,String unit,String reason) {
        return row("status","calculated","value",v.setScale(2,RoundingMode.HALF_UP),
                "unrounded",v,"unit",unit,"reason",reason);
    }
    private static BigDecimal measured(Map<?,?> m, LocalDate asOf, String condition, boolean historical) {
        LocalDate d=date(m.get("date"));
        if (!"measured".equals(m.get("state")) || d==null || asOf==null || d.isAfter(asOf)
                || !condition.equals(m.get("braceState")) || s(m.get("method")).isEmpty()
                || s(m.get("source")).isEmpty() || (historical && !yes(m.get("sameCurveConfirmed")))) return null;
        return number(m.get("value"),180);
    }
    private static boolean ordered(Map<?,?> a,Map<?,?> b) {
        LocalDate d=date(a.get("date")), e=date(b.get("date"));
        return d!=null && e!=null && !e.isBefore(d);
    }
    private static BigDecimal rate(BigDecimal a,BigDecimal b) {
        return a.subtract(b).multiply(HUNDRED).divide(a,MC);
    }
    private static Map<String,Object> correction(BigDecimal a, BigDecimal b, String reason) {
        Map<String,Object> result=value(rate(a,b),"%",reason);
        result.put("baselineDeg",a);result.put("actualDeg",b);result.put("improvementDeg",a.subtract(b));
        result.put("changeDeg",b.subtract(a));
        return result;
    }
    private static boolean positive(BigDecimal v) {return v!=null&&v.signum()>0;}
    private static boolean sameEndplates(Map<?,?> a, Map<?,?> b) {
        return !s(a.get("upper")).isEmpty() && !s(a.get("lower")).isEmpty()
                && s(a.get("upper")).equalsIgnoreCase(s(b.get("upper")))
                && s(a.get("lower")).equalsIgnoreCase(s(b.get("lower")));
    }
    public static Map<String,Object> calculate(Map<?,?> patient, Map<?,?> curve, LocalDate asOf) {
        Map<?,?> p=map(curve.get("prognosis"));
        Map<?,?> natural=map(p.get("naturalBaseline")), maturity=map(p.get("baselineRisser"));
        Map<?,?> pre=map(p.get("preBrace")), in=map(p.get("inBrace")), base=map(p.get("cycleBaseline"));
        Map<?,?> goal=map(p.get("goal"));
        BigDecimal n=measured(natural,asOf,"out",true), r=number(maturity.get("value"),5);
        LocalDate dob=date(patient.get("birthDate")), nd=date(natural.get("date"));
        Map<String,Object> pf=missing("insufficient","需核实未治疗基线、同日Risser及出生日期");
        if (n!=null && nd!=null && dob!=null && nd.isAfter(dob) && yes(natural.get("untreatedConfirmed"))
                && "measured".equals(maturity.get("state")) && r!=null && r.stripTrailingZeros().scale()<=0
                && "US".equals(maturity.get("system")) && nd.equals(date(maturity.get("date")))
                && !s(maturity.get("source")).isEmpty() && !s(maturity.get("method")).isEmpty()) {
            int age=Period.between(dob,nd).getYears();
            if (age>0) {
                pf=value(n.subtract(r.multiply(BigDecimal.valueOf(3))).divide(BigDecimal.valueOf(age),MC),
                        "PF","仅为算术参考，原始曲线及适用性未完成核实；不可推算进展概率或疗效");
                pf.put("ageYears",age);pf.put("cobbDeg",n);pf.put("risser",r);
                pf.put("applicability","AIS".equals(patient.get("onsetType")) && age>=10 && age<18
                        && "idiopathic".equals(patient.get("etiology")) && n.compareTo(BigDecimal.valueOf(5))>=0
                        && n.compareTo(BigDecimal.valueOf(29))<=0
                        ? "原研究适用性仍待复核" : "超出或未确认研究人群，仅算术参考");
            }
        }
        BigDecimal a=measured(pre,asOf,"out",true), b=measured(in,asOf,"in",true);
        Map<String,Object> ibc=missing("pending","待确认支具状态和同弯段支具内外片");
        if ("no".equals(p.get("braceUse"))) ibc=missing("not_applicable","未使用支具");
        else if ("yes".equals(p.get("braceUse")) && positive(a)&&b!=null) {
            if (ordered(pre,in) && yes(p.get("braceComparable")) && sameEndplates(pre,in)
                    && !s(p.get("braceId")).isEmpty() && !s(p.get("fittingId")).isEmpty()) {
                ibc=correction(a,b,"冠状面即时矫正；不是长期疗效、成功概率或三维矫正");
            } else ibc=missing("review_required","需确认同一支具适配、同弯端椎、片期和条件");
        }
        BigDecimal baseline=measured(base,asOf,"out",true), current=measured(curve,asOf,"out",false);
        String stage=s(p.get("stage"));
        LocalDate start=date(p.get("cycleStart")), end=date(p.get("cycleEnd")), cd=date(curve.get("date"));
        boolean timing=start!=null && cd!=null && !dateOrAfter(base.get("date"),start) && !cd.isBefore(start);
        boolean comparable=positive(baseline)&&current!=null&&timing&&ordered(base,curve)
                && yes(p.get("cycleComparable")) && sameEndplates(base,curve)
                && ("no".equals(p.get("braceUse")) || ("yes".equals(p.get("braceUse")) && number(curve.get("outOfBraceHours"),100000)!=null));
        Map<String,Object> stageRate=missing("not_applicable","非治疗进行中");
        Map<String,Object> fcr=missing("pending","治疗结束且同条件脱支具测量确认后计算");
        Map<String,Object> follow=missing("pending","待独立随访测量");
        String trend=current!=null&&positive(baseline)&&current.subtract(baseline).compareTo(BigDecimal.valueOf(5))>=0
                ? "角度增加至少5°，可能进展；须核对测量误差、端椎、体位及条件"
                : "仅描述角度差异，测量误差可能影响解释";
        if ("ongoing".equals(stage)) stageRate=comparable?correction(baseline,current,trend):missing("pending","待核对疗程基线、脱支具及可比条件");
        if ("ended".equals(stage) && comparable && end!=null && !end.isBefore(start)
                && cd.equals(end) && yes(p.get("endConfirmed"))) fcr=correction(baseline,current,trend);
        if ("followup".equals(stage) && comparable && end!=null && !end.isBefore(start)
                && cd.isAfter(end) && yes(p.get("endConfirmed"))) {
            follow=correction(baseline,current,trend);
            Map<?,?> terminal=map(p.get("terminalMeasurement"));
            BigDecimal last=measured(terminal,asOf,"out",true);
            if (last!=null && end.equals(date(terminal.get("date"))) && yes(p.get("terminalComparable"))
                    && sameEndplates(base,terminal) && ("no".equals(p.get("braceUse")) || number(terminal.get("outOfBraceHours"),100000)!=null)) {
                fcr=correction(baseline,last,"独立治疗结束测量；随访不得覆盖此值");
                follow.put("changeSinceEndDeg",current.subtract(last));
            }
        }
        Map<String,Object> target=missing("insufficient","待设置角度目标、比较条件和时间点");
        BigDecimal threshold=number(goal.get("threshold"),180);
        String operator=s(goal.get("operator"));
        LocalDate horizon=date(goal.get("date"));
        if (positive(baseline)&&threshold!=null&&Arrays.asList("lt","lte").contains(operator)
                && horizon!=null && start!=null && !dateOrAfter(base.get("date"),start) && !horizon.isBefore(start)
                && "out".equals(goal.get("condition")) && !s(goal.get("treatmentScenario")).isEmpty()) {
            BigDecimal required=rate(baseline,threshold);
            target=value(required,"%","所需矫正率不是概率");
            target.put("operator","lt".equals(operator)?">":"≥");target.put("thresholdDeg",threshold);
            target.put("goalDate",horizon.toString());
            if (comparable) {
                boolean met="lt".equals(operator)?current.compareTo(threshold)<0:current.compareTo(threshold)<=0;
                target.put("angleThresholdMet",met);
                target.put("goalState",cd.equals(horizon)?(met?"本时点达到角度阈值":"本时点未达到角度阈值"):
                        (met?"当前角度满足；目标时点待核实":"当前角度尚未满足；目标时点待核实"));
                target.put("differenceDeg",current.subtract(threshold));
                if (baseline.compareTo(threshold)>0) target.put("progressPercent",
                        baseline.subtract(current).multiply(HUNDRED).divide(baseline.subtract(threshold),MC).setScale(2,RoundingMode.HALF_UP));
            }
        }
        if(s(curve.get("segment")).isEmpty()||!Arrays.asList("左","右").contains(curve.get("convexity"))){
            pf=missing("insufficient","待确认弯段及凸侧");
            if(!"no".equals(p.get("braceUse")))ibc=missing("insufficient","待确认弯段及凸侧");
            stageRate=missing("insufficient","待确认弯段及凸侧");fcr=missing("insufficient","待确认弯段及凸侧");
            follow=missing("insufficient","待确认弯段及凸侧");target=missing("insufficient","待确认弯段及凸侧");
        }
        return row("ruleVersion",RULE,"evidenceVersion",EVIDENCE,"pf",pf,"ibc",ibc,
                "stageCorrection",stageRate,"fcr",fcr,"followupCorrection",follow,"target",target,
                "tcp",missing("model_unavailable","当前证据不足，暂无法可靠计算个体达标概率；未启用预测模型"));
    }
    private static boolean dateOrAfter(Object x,LocalDate max) {
        LocalDate d=date(x);return d==null || d.isAfter(max);
    }
}
