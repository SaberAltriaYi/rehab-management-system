package cn.iocoder.yudao.module.rehab.service.report;

import org.junit.jupiter.api.Test;

import java.util.*;

import static org.junit.jupiter.api.Assertions.*;

class RehabReportTableLayoutVersionTest {
    private static Map<String,Object> values(Object... entries) {
        Map<String,Object> result=new LinkedHashMap<>();
        for(int i=0;i<entries.length;i+=2)result.put((String)entries[i],entries[i+1]);
        return result;
    }

    @Test
    void v3OmitsOnlyTechnicalScoliosisSchemaAndPreservesClinicalRows() {
        Map<String,Object> scoliosis=values("schemaVersion","scoliosis-v1",
                "fields",values("imaging","SYNTHETIC source"),
                "measurements",values("atrThoracic",values("state","measured","value",0),
                        "atrLumbar",values("state","unmeasured")),
                "curves",Arrays.asList(values("role","主弯","segment","胸段","value",24,"state","measured"),
                        values("role","次弯","segment","腰段","value",15,"state","measured")),
                "additionalClinicalNote","保留的补充临床记录");
        Map<String,Object> payload=values("layoutVersion","clinical-table-v2",
                "assessment",values("assessmentType","adolescent_scoliosis"),
                "rawModules",values("scoliosis",values("rawData",scoliosis)));
        assertTrue(RehabReportTableLayout.supports(payload));
        String prior=RehabReportTableLayout.html(payload);
        assertTrue(prior.contains("schemaVersion"));
        payload.put("layoutVersion",RehabReportTableLayout.VERSION);
        String revised=RehabReportTableLayout.html(payload);
        assertFalse(revised.contains("schemaVersion"));
        for(String required:Arrays.asList("SYNTHETIC source","24 / 实测","15 / 实测","未测",
                "<td>0</td>","保留的补充临床记录"))assertTrue(revised.contains(required),required);
        assertEquals("scoliosis-v1",scoliosis.get("schemaVersion"));
        payload.put("layoutVersion","clinical-table-v2");
        assertEquals(prior,RehabReportTableLayout.html(payload));
    }

    @Test
    void v3CompactComprehensiveSelectionRetainsUnknownModulesAndNotes() {
        Map<String,Object> raw=values("selectedModules",Arrays.asList("static_assessment","fms","ybt","observation_only","future_module"),
                "clinicalNote","长中文记录不能被截断");
        Map<String,Object> payload=values("layoutVersion",RehabReportTableLayout.VERSION,
                "assessment",values("assessmentType","comprehensive_assessment"),
                "rawModules",values("comprehensive",values("rawData",raw)));
        String html=RehabReportTableLayout.html(payload);
        assertTrue(html.contains("静态体态、FMS、YBT、人工观察、future_module"));
        assertTrue(html.contains("长中文记录不能被截断"));
        assertEquals(5,((List<?>)raw.get("selectedModules")).size());
        assertTrue(html.contains("font-size:11pt"));
    }
}
