package cn.iocoder.yudao.module.rehab.service.assessment;

import cn.iocoder.yudao.framework.common.exception.ServiceException;
import org.junit.jupiter.api.Test;
import java.time.LocalDate;
import java.math.BigDecimal;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;

class ScoliosisPrognosisV1Test {
    static final LocalDate NOW=LocalDate.parse("2026-11-27");
    static final LocalDate BIRTH=LocalDate.parse("2016-01-01");
    static Map<String,Object> m(Object... kv){
        Map<String,Object> x=new LinkedHashMap<>();
        for(int i=0;i<kv.length;i+=2)x.put((String)kv[i],kv[i+1]);return x;
    }
    static Map<String,Object> measure(Number value,String date,String state){
        return m("state","measured","value",value,"date",date,"braceState",state,"method","standing PA; synthetic",
                "source","SYNTHETIC test image","sameCurveConfirmed",true,"upper","T5","lower","T11","outOfBraceHours",24);
    }
    static Map<String,Object> ctx(){
        return m("birthDate",BIRTH.toString(),"birthDateConfirmed",true,"birthDateSource","synthetic record",
                "onsetType","JIS","etiology","idiopathic");
    }
    static Map<String,Object> curve(){
        Map<String,Object> natural=measure(25,"2025-02-01","out");natural.put("untreatedConfirmed",true);
        Map<String,Object> p=m("naturalBaseline",natural,
                "baselineRisser",m("state","measured","value",0,"system","US","date","2025-02-01","source","synthetic","method","PA"),
                "preBrace",measure(25,"2025-02-01","out"),"inBrace",measure(8,"2025-03-01","in"),
                "cycleBaseline",measure(25,"2025-02-01","out"),
                "braceUse","yes","braceId","test brace","fittingId","test fitting","braceComparable",true,
                "cycleStart","2025-02-01","cycleEnd",NOW.toString(),"stage","ended","endConfirmed",true,"cycleComparable",true,
                "goal",m("threshold",10,"operator","lt","date",NOW.toString(),"condition","out","treatmentScenario","synthetic end"));
        Map<String,Object> c=measure(9,NOW.toString(),"out");c.remove("sameCurveConfirmed");
        c.putAll(m("role","主弯","segment","胸段","convexity","右","apex","T8","curveId","curve-test-1","prognosis",p));return c;
    }
    @SuppressWarnings("unchecked") static Map<String,Object> p(Map<String,Object> c){return (Map<String,Object>)c.get("prognosis");}
    @SuppressWarnings("unchecked") static Map<String,Object> nested(Map<String,Object> c,String key){return (Map<String,Object>)c.get(key);}
    static Map<String,Object> result(Map<String,Object> c){return ScoliosisPrognosisV1.calculate(ctx(),c,NOW);}
    static void val(Map<String,Object> result,String k,String expected){
        assertEquals(new BigDecimal(expected),nested(result,k).get("value"),k);
    }
    static void status(Map<String,Object> result,String k,String expected){
        assertEquals(expected,nested(result,k).get("status"),k);assertNull(nested(result,k).get("value"),k);
    }
    @Test void A_basic(){
        Map<String,Object> r=result(curve());
        val(r,"pf","2.78");val(r,"ibc","68.00");val(r,"fcr","64.00");val(r,"target","60.00");
        assertEquals(">",nested(r,"target").get("operator"));
        assertEquals(true,nested(r,"target").get("angleThresholdMet"));
        assertEquals(9,nested(r,"pf").get("ageYears"));
        assertTrue(nested(r,"pf").get("applicability").toString().contains("超出"));
        status(r,"tcp","model_unavailable");
    }
    @Test void B_missingDoesNotBecomeZero(){
        Map<String,Object> c=curve();p(c).remove("baselineRisser");p(c).remove("inBrace");c.put("value",null);c.put("state","unmeasured");
        Map<String,Object> r=result(c);status(r,"pf","insufficient");status(r,"ibc","pending");status(r,"fcr","pending");status(r,"tcp","model_unavailable");
    }
    @Test void C_progression(){
        Map<String,Object> c=curve();c.put("value",30);Map<String,Object> r=result(c);val(r,"fcr","-20.00");
        assertEquals(new BigDecimal("5"),nested(r,"fcr").get("changeDeg"));
        assertTrue(nested(r,"fcr").get("reason").toString().contains("可能进展"));
    }
    @Test void D_separateCurves(){
        Map<String,Object> c=curve();c.put("role","次弯");c.put("segment","腰段");c.put("convexity","左");c.put("curveId","second");
        nested(p(c),"preBrace").put("value",20);nested(p(c),"inBrace").put("value",12);nested(p(c),"cycleBaseline").put("value",20);c.put("value",18);
        val(result(c),"ibc","40.00");val(result(c),"fcr","10.00");val(result(curve()),"ibc","68.00");
    }
    @Test void E_withoutBrace(){
        Map<String,Object> c=curve();p(c).put("braceUse","no");c.remove("outOfBraceHours");
        status(result(c),"ibc","not_applicable");val(result(c),"fcr","64.00");
    }
    @Test void F_ongoing(){
        Map<String,Object> c=curve();p(c).put("stage","ongoing");p(c).remove("cycleEnd");
        val(result(c),"stageCorrection","64.00");status(result(c),"fcr","pending");
    }
    @Test void G_strictBoundary(){
        Map<String,Object> c=curve();c.put("value",10);
        assertEquals(false,nested(result(c),"target").get("angleThresholdMet"));
        nested(p(c),"goal").put("operator","lte");assertEquals(true,nested(result(c),"target").get("angleThresholdMet"));
    }
    @Test void H_noModelForAnyPopulation(){
        Map<String,Object> c=curve();status(result(c),"tcp","model_unavailable");
        Map<String,Object> ais=ctx();ais.put("onsetType","AIS");
        status(ScoliosisPrognosisV1.calculate(ais,c,NOW),"tcp","model_unavailable");
    }
    @Test void negativePfAndZeroAngleAreValid(){
        Map<String,Object> c=curve();nested(p(c),"naturalBaseline").put("value",5);nested(p(c),"baselineRisser").put("value",5);
        nested(p(c),"inBrace").put("value",0);val(result(c),"pf","-1.11");val(result(c),"ibc","100.00");
    }
    @Test void unknownRisserAndZeroDenominatorBlock(){
        Map<String,Object> c=curve();nested(p(c),"baselineRisser").put("system","French");nested(p(c),"preBrace").put("value",0);nested(p(c),"cycleBaseline").put("value",0);
        status(result(c),"pf","insufficient");status(result(c),"ibc","pending");status(result(c),"fcr","pending");status(result(c),"target","insufficient");
    }
    @Test void incompatibleAndInBraceCurrentBlocked(){
        Map<String,Object> c=curve();nested(p(c),"inBrace").put("lower","T12");c.put("braceState","in");
        status(result(c),"ibc","review_required");status(result(c),"fcr","pending");assertNull(nested(result(c),"target").get("angleThresholdMet"));
    }
    @Test void independentFollowUpRetainsEndResult(){
        Map<String,Object> c=curve();p(c).put("stage","followup");p(c).put("cycleEnd","2026-11-01");
        p(c).put("terminalMeasurement",measure(8,"2026-11-01","out"));p(c).put("terminalComparable",true);
        val(result(c),"fcr","68.00");val(result(c),"followupCorrection","64.00");
        assertEquals(new BigDecimal("1"),nested(result(c),"followupCorrection").get("changeSinceEndDeg"));
    }
    @Test void mismatchedDobDoesNotChangePatientAndBlocksPf(){
        Map<String,Object> c=curve();Map<String,Object> d=m("schemaVersion","scoliosis-v2","prognosisContext",ctx(),"curves",Collections.singletonList(c));
        Map<String,Object> out=ScoliosisPrognosisSnapshot.enrich(d,NOW,BIRTH.plusYears(1),1L,2L);
        Map<String,Object> r=firstResult(out);status(r,"pf","insufficient");val(r,"ibc","68.00");
    }
    @SuppressWarnings("unchecked") static Map<String,Object> firstResult(Map<String,Object> out){
        return nested(((List<Map<String,Object>>)out.get("curves")).get(0),"prognosisResult");
    }
    @Test void serverReplacesInjectedResultAndRejectsForeignReferences(){
        Map<String,Object> c=curve();c.put("prognosisResult",m("tcp",m("value",99)));
        Map<String,Object> d=m("schemaVersion","scoliosis-v2","prognosisContext",ctx(),"curves",Collections.singletonList(c));
        Map<String,Object> out=ScoliosisPrognosisSnapshot.enrich(d,NOW,BIRTH,1L,2L);
        status(firstResult(out),"tcp","model_unavailable");val(firstResult(out),"pf","2.78");
        p(c).put("assessmentId",999L);
        assertThrows(ServiceException.class,()->ScoliosisPrognosisSnapshot.enrich(
                m("schemaVersion","scoliosis-v2","prognosisContext",ctx(),"curves",Collections.singletonList(c)),NOW,BIRTH,1L,2L));
    }
    @Test void rejectsFutureMeasurementAndUnmeasuredNumericValue(){
        Map<String,Object> c=curve();nested(p(c),"inBrace").put("date","2026-11-28");
        assertThrows(ServiceException.class,()->ScoliosisPrognosisSnapshot.enrich(m("schemaVersion","scoliosis-v2","prognosisContext",ctx(),"curves",Collections.singletonList(c)),NOW,BIRTH,1L,2L));
        nested(p(c),"inBrace").put("date","2026-11-27");nested(p(c),"inBrace").put("state","unmeasured");
        assertThrows(ServiceException.class,()->ScoliosisPrognosisSnapshot.enrich(m("schemaVersion","scoliosis-v2","prognosisContext",ctx(),"curves",Collections.singletonList(c)),NOW,BIRTH,1L,2L));
    }
}
