package cn.iocoder.yudao.module.rehab.service.assessment;

import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentModuleDataDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentRecordDO;
import cn.iocoder.yudao.module.rehab.dal.mysql.assessment.RehabAssessmentRecordMapper;
import cn.iocoder.yudao.module.rehab.controller.admin.assessment.vo.RehabSfmaTransferReqVO;
import cn.iocoder.yudao.module.rehab.service.RehabClinicalSources;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import java.time.LocalDate;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class RehabSfmaTransferTest {
    private RehabAssessmentRecordDO source() {
        return RehabAssessmentRecordDO.builder().id(10L).patientId(20L).episodeId(30L)
                .assessmentNo("TEST-SFMA").assessmentDate(LocalDate.of(2026, 12, 1)).assessmentType("sfma").build();
    }
    private RehabAssessmentModuleDataDO module() {
        return RehabAssessmentModuleDataDO.builder().id(11L).assessmentId(10L).moduleType("sfma").version("v1")
                .dataJson("{\"top_tier\":{\"a\":{\"side\":\"left\",\"classification\":\"DN\",\"test_name_zh\":\"A\"},\"b\":{\"side\":\"right\",\"classification\":\"DP\",\"test_name_zh\":\"B\"},\"c\":{\"side\":\"none\",\"classification\":\"FN\"}}}").build();
    }
    @Test void copiesOnlySelectedObservationAndRejectsStaleSource() {
        RehabAssessmentRecordDO a=source(); RehabAssessmentModuleDataDO m=module(); String version=RehabSfmaTransfer.version(a,m);
        assertEquals(new HashSet<>(Arrays.asList("top:a","top:b")),RehabSfmaTransfer.findings(m.getDataJson()).keySet());
        Map<String,Object> snap=RehabSfmaTransfer.snapshot(a,m,version,Arrays.asList("top:b"));
        List<?> rows=(List<?>)snap.get("findings");
        assertEquals(1,rows.size()); assertEquals("right",((Map<?,?>)rows.get(0)).get("side"));
        assertEquals("2026-12-01",snap.get("source_date"));
        assertThrows(IllegalArgumentException.class,()->RehabSfmaTransfer.snapshot(a,m,version,Arrays.asList("top:c")));
        m.setDataJson("{}");
        assertThrows(IllegalArgumentException.class,()->RehabSfmaTransfer.snapshot(a,m,version,Arrays.asList("top:b")));
    }
    @Test void preservesServerOwnedReferenceAndNormalManualInput() {
        RehabAssessmentRecordDO a=source(); RehabAssessmentModuleDataDO m=module();
        Map<String,Object> ref=RehabSfmaTransfer.snapshot(a,m,RehabSfmaTransfer.version(a,m),Arrays.asList("top:a"));
        Object saved=RehabSfmaTransfer.protectReference(Collections.singletonMap("manual","ok"),null,ref);
        Object edited=RehabSfmaTransfer.protectReference(Collections.singletonMap("source_transfer",Collections.singletonMap("forged",true)),JsonUtils.toJsonString(saved),null);
        assertEquals(JsonUtils.toJsonString(ref),JsonUtils.toJsonString(((Map<?,?>)edited).get("source_transfer")));
        assertThrows(IllegalArgumentException.class,()->RehabSfmaTransfer.protectReference(Collections.singletonMap("source_transfer",ref),null,null));
        assertEquals(Collections.singletonMap("manual","ok"),RehabSfmaTransfer.protectReference(Collections.singletonMap("manual","ok"),null,null));
    }
    @Test void excludesPendingReviewAndHistoricalOdsAndKeepsSides() {
        String step="{\"test_code\":\"step\",\"status\":\"completed\",\"left_classification\":\"DN\",\"right_classification\":\"DP\"}";
        String w="{\"workflow_name_zh\":\"test\",\"trigger_classifications\":[{\"test_code\":\"a\",\"classification\":\"DN\"}],\"steps\":["+step+"]}";
        String json="{\"top_tier\":{\"a\":{\"side\":\"left\",\"classification\":\"DN\"}},\"book_protocol\":{\"protocol_id\":\"sfma_book_cn\",\"protocol_version\":\"2026.07\",\"workflows\":{\"msf\":"+w+",\"ods\":"+w+",\"msr\":{\"review_required\":true,"+w.substring(1)+"}}}}";
        assertTrue(RehabSfmaTransfer.hasPendingReview(json));
        assertEquals(new HashSet<>(Arrays.asList("top:a","step:msf:step:left","step:msf:step:right")),RehabSfmaTransfer.findings(json).keySet());
    }
    @Test void repeatReturnsExistingTargetWithoutInsertAndChecksAccess() {
        RehabAssessmentServiceImpl svc=new RehabAssessmentServiceImpl(); RehabAssessmentRecordMapper mapper=mock(RehabAssessmentRecordMapper.class);
        RehabDataPermissionService permission=mock(RehabDataPermissionService.class); RehabClinicalSources clinical=mock(RehabClinicalSources.class);
        ReflectionTestUtils.setField(svc,"assessmentRecordMapper",mapper);
        ReflectionTestUtils.setField(svc,"dataPermissionService",permission);
        ReflectionTestUtils.setField(svc,"clinicalSources",clinical);
        RehabAssessmentRecordDO a=source();RehabAssessmentModuleDataDO m=module();String version=RehabSfmaTransfer.version(a,m);
        Map<String,Object> ref=RehabSfmaTransfer.snapshot(a,m,version,Arrays.asList("top:a"));
        when(mapper.selectById(10L)).thenReturn(a);
        when(permission.canReadPatient(20L,1L)).thenReturn(true);
        when(clinical.assessment(10L)).thenReturn(a);
        when(clinical.module(10L,"sfma")).thenReturn(m);
        when(clinical.nasmAssessments(20L,30L)).thenReturn(Arrays.asList(RehabAssessmentRecordDO.builder().id(99L).assessmentNo("TEST-NASM").build()));
        when(clinical.module(99L,"nasm")).thenReturn(RehabAssessmentModuleDataDO.builder().dataJson(JsonUtils.toJsonString(Collections.singletonMap("source_transfer",ref))).build());
        RehabSfmaTransferReqVO req=new RehabSfmaTransferReqVO();req.setSourceAssessmentId(10L);req.setSourceVersion(version);req.setFindingIds(Arrays.asList("top:a"));
        assertEquals(99L,svc.transferSfmaToNasm(req,1L).getId());
        assertEquals(99L,svc.transferSfmaToNasm(req,1L).getId());
        verify(mapper,never()).insert(any(RehabAssessmentRecordDO.class));
        assertThrows(RuntimeException.class,()->svc.transferSfmaToNasm(req,2L));
        assertEquals(RehabSfmaTransfer.key(10L,version,Arrays.asList("a","b")),RehabSfmaTransfer.key(10L,version,Arrays.asList("b","a")));
    }
}
