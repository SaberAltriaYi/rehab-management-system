package cn.iocoder.yudao.module.rehab.service.report;

import cn.iocoder.yudao.framework.common.exception.ServiceException;
import cn.iocoder.yudao.framework.common.pojo.PageResult;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportLockReqVO;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportUnlockReqVO;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportGenerateReqVO;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportGenerateRespVO;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportPageReqVO;
import cn.iocoder.yudao.module.rehab.controller.admin.report.vo.RehabReportPatientRespVO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentModuleDataDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentOperationLogDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentRecordDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.episode.RehabEpisodeDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.patient.RehabPatientDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.report.RehabReportDO;
import cn.iocoder.yudao.module.rehab.dal.mysql.report.RehabReportVersionMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.assessment.RehabAssessmentModuleDataMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.assessment.RehabAssessmentOperationLogMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.assessment.RehabAssessmentRecordMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.assignment.RehabTherapistAssignmentMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.episode.RehabEpisodeMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.patient.RehabPatientMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.report.RehabReportMapper;
import cn.iocoder.yudao.module.rehab.enums.RehabRoleCodeConstants;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import cn.iocoder.yudao.module.rehab.service.log.RehabAuditLogService;
import cn.iocoder.yudao.module.rehab.service.notification.RehabNotificationService;
import cn.iocoder.yudao.module.system.api.permission.PermissionApi;
import cn.iocoder.yudao.module.system.api.user.AdminUserApi;
import org.apache.poi.xwpf.usermodel.XWPFDocument;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Collections;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.PATIENT_NO_PERMISSION;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.REPORT_CAN_NOT_EXPORT;

@ExtendWith(MockitoExtension.class)
class RehabReportServiceImplTest {

    private RehabReportServiceImpl reportService;

    @Mock
    private RehabReportVersionSequence reportVersionSequence;
    @Mock
    private RehabReportGenerationRequests generationRequests;

    @Mock
    private RehabReportMapper reportMapper;
    @Mock
    private RehabAssessmentRecordMapper assessmentRecordMapper;
    @Mock
    private RehabAssessmentModuleDataMapper moduleDataMapper;
    @Mock
    private RehabAssessmentOperationLogMapper assessmentOperationLogMapper;
    @Mock
    private RehabPatientMapper patientMapper;
    @Mock
    private RehabEpisodeMapper episodeMapper;
    @Mock
    private RehabTherapistAssignmentMapper assignmentMapper;
    @Mock
    private PermissionApi permissionApi;
    @Mock
    private AdminUserApi adminUserApi;
    @Mock
    private RehabReportVersionMapper reportVersionMapper;
    @Mock
    private RehabAuditLogService auditLogService;
    @Mock
    private RehabNotificationService notificationService;

    @BeforeEach
    void setUp() throws IOException {
        reportService = new RehabReportServiceImpl();
        ReflectionTestUtils.setField(reportService, "clinicalSources",
                cn.iocoder.yudao.module.rehab.service.ClinicalSourcesTestAdapter.bridge(patientMapper, episodeMapper, assessmentRecordMapper, moduleDataMapper, reportMapper));
        ReflectionTestUtils.setField(reportService, "reportVersionSequence", reportVersionSequence);
        ReflectionTestUtils.setField(reportService, "generationRequests", generationRequests);

        RehabDataPermissionService dataPermissionService = new RehabDataPermissionService();
        ReflectionTestUtils.setField(dataPermissionService, "permissionApi", permissionApi);
        ReflectionTestUtils.setField(dataPermissionService, "patientMapper", patientMapper);
        ReflectionTestUtils.setField(dataPermissionService, "assignmentMapper", assignmentMapper);

        ReflectionTestUtils.setField(reportService, "reportMapper", reportMapper);
        ReflectionTestUtils.setField(reportService, "assessmentRecordMapper", assessmentRecordMapper);
        ReflectionTestUtils.setField(reportService, "moduleDataMapper", moduleDataMapper);
        ReflectionTestUtils.setField(reportService, "assessmentOperationLogMapper", assessmentOperationLogMapper);
        ReflectionTestUtils.setField(reportService, "patientMapper", patientMapper);
        ReflectionTestUtils.setField(reportService, "episodeMapper", episodeMapper);
        ReflectionTestUtils.setField(reportService, "dataPermissionService", dataPermissionService);
        ReflectionTestUtils.setField(reportService, "permissionApi", permissionApi);
        ReflectionTestUtils.setField(reportService, "adminUserApi", adminUserApi);
        ReflectionTestUtils.setField(reportService, "reportVersionMapper", reportVersionMapper);
        ReflectionTestUtils.setField(reportService, "auditLogService", auditLogService);
        ReflectionTestUtils.setField(reportService, "notificationService", notificationService);
        ReflectionTestUtils.setField(reportService, "storagePath", Files.createTempDirectory("rehab-report-test").toString());
        ReflectionTestUtils.setField(reportService, "libreOfficePath", "disabled");
    }

    @Test
    void syntheticReportHasSourceInPayloadAndVisibleHtmlAndDocxWarnings() throws Exception {
        java.util.Map<String, Object> payload = ReflectionTestUtils.invokeMethod(reportService, "buildReportPayload",
                "SYNTHETIC-REPORT-01", RehabPatientDO.builder().id(81L).name("模拟患者")
                        .dataOrigin("SYNTHETIC").build(), null,
                RehabAssessmentRecordDO.builder().id(82L).build(), Collections.emptyList());
        assertEquals("SYNTHETIC", payload.get("dataOrigin"));
        String html = ReflectionTestUtils.invokeMethod(reportService, "buildHtml", payload);
        assertTrue(html.contains("模拟数据／非临床用途"));
        java.nio.file.Path path = java.nio.file.Path.of((String) ReflectionTestUtils.getField(reportService, "storagePath"), "synthetic.docx");
        ReflectionTestUtils.invokeMethod(reportService, "generateDocx", payload, path.toString());
        try (XWPFDocument document = new XWPFDocument(Files.newInputStream(path))) {
            assertTrue(document.getParagraphs().get(0).getText().startsWith("【模拟数据／非临床用途】"));
            assertEquals("C00000", document.getParagraphs().get(0).getRuns().get(0).getColor());
            assertTrue(document.getParagraphs().get(0).getRuns().get(0).isBold());
        }
    }

    @Test
    void historicalBusinessReportStillPreviewsWithoutSyntheticWarning() {
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(patientMapper.selectById(81L)).thenReturn(RehabPatientDO.builder().id(81L).dataOrigin("REAL").build());
        when(reportMapper.selectById(82L)).thenReturn(RehabReportDO.builder().id(82L).patientId(81L)
                .reportJson("{\"reportNo\":\"SYNTHETIC-FIXTURE-LEGACY\",\"sections\":[]}").build());
        assertFalse(reportService.previewReport(82L, 1L).getHtml().contains("模拟数据／非临床用途"));
    }

    @Test
    void relabeledPatientCannotExportOrPreviewCachedUnmarkedReportAndOriginalBytesRemain() throws Exception {
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(patientMapper.selectById(81L)).thenReturn(RehabPatientDO.builder().id(81L).dataOrigin("SYNTHETIC").build());
        java.nio.file.Path original = java.nio.file.Path.of((String) ReflectionTestUtils.getField(reportService, "storagePath"), "original.bin");
        byte[] bytes = "SYNTHETIC_IMMUTABLE_ORIGINAL".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        Files.write(original, bytes);
        when(reportMapper.selectById(82L)).thenReturn(RehabReportDO.builder().id(82L).patientId(81L)
                .reportStatus("approved").reportJson("{\"dataOrigin\":\"REAL\"}")
                .docxPath(original.toString()).pdfPath(original.toString()).htmlSnapshotPath(original.toString()).build());
        for (org.junit.jupiter.api.function.Executable operation : List.<org.junit.jupiter.api.function.Executable>of(
                () -> reportService.exportDocx(82L, 1L), () -> reportService.exportPdf(82L, 1L),
                () -> reportService.previewReport(82L, 1L))) {
            ServiceException error = assertThrows(ServiceException.class, operation);
            assertEquals(cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.REPORT_DATA_ORIGIN_CHANGED.getCode(), error.getCode());
        }
        assertArrayEquals(bytes, Files.readAllBytes(original));
        verify(reportMapper, never()).updateById(any(RehabReportDO.class));
    }

    @Test
    void archivedSyntheticReportRetainsWarningAndUnknownSourceFailsClosed() {
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(patientMapper.selectById(81L)).thenReturn(RehabPatientDO.builder().id(81L).dataOrigin("SYNTHETIC_ARCHIVED").build());
        RehabReportDO report = RehabReportDO.builder().id(82L).patientId(81L)
                .reportJson("{\"dataOrigin\":\"SYNTHETIC\"}").build();
        when(reportMapper.selectById(82L)).thenReturn(report);
        assertTrue(reportService.previewReport(82L, 1L).getHtml().contains("模拟数据／非临床用途"));
        report.setReportJson("{\"dataOrigin\":\"UNKNOWN\"}");
        assertThrows(ServiceException.class, () -> reportService.previewReport(82L, 1L));
    }

    @Test
    void authorizedRequestReplayReturnsBeforeReadingModulesOrWritingAudit() {
        RehabReportGenerateReqVO request = new RehabReportGenerateReqVO();
        request.setAssessmentId(20001L);
        request.setRequestKey("019f1234-abcd-4abc-8abc-0123456789ab");
        when(assessmentRecordMapper.selectById(20001L)).thenReturn(RehabAssessmentRecordDO.builder()
                .id(20001L).patientId(10001L).assessmentType("initial").build());
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        RehabReportGenerateRespVO original = new RehabReportGenerateRespVO();
        original.setId(30001L); original.setReportVersion(7); original.setReportNo("SYNTHETIC-REPLAY");
        when(generationRequests.fingerprint(eq(20001L), anyString(), eq("auto"), isNull())).thenReturn("SYNTHETIC_FINGERPRINT");
        when(generationRequests.findCompleted(20001L, 1L, request.getRequestKey(), "SYNTHETIC_FINGERPRINT")).thenReturn(original);
        when(patientMapper.selectById(10001L)).thenReturn(RehabPatientDO.builder().id(10001L).build());
        assertSame(original, reportService.generateReport(request, 1L));
        verifyNoInteractions(moduleDataMapper, episodeMapper, reportMapper, reportVersionSequence,
                reportVersionMapper, auditLogService, assessmentOperationLogMapper);
    }

    @Test
    void imageSelectionWithoutAssessmentDetailPermissionIsRejectedBeforeReportCreation() {
        RehabReportGenerateReqVO req = new RehabReportGenerateReqVO();
        req.setAssessmentId(20001L);
        req.setClinicalImageAttachmentIds(Collections.singletonList(123L));
        when(assessmentRecordMapper.selectById(20001L)).thenReturn(RehabAssessmentRecordDO.builder()
                .id(20001L).patientId(10001L).assessmentType("initial").build());
        when(patientMapper.selectById(10001L)).thenReturn(RehabPatientDO.builder().id(10001L).build());
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(permissionApi.hasAnyPermissions(1L, "rehab:assessment:detail")).thenReturn(false);
        assertThrows(cn.iocoder.yudao.framework.common.exception.ServiceException.class,
                () -> reportService.generateReport(req, 1L));
        verify(permissionApi).hasAnyPermissions(1L, "rehab:assessment:detail");
        verifyNoInteractions(reportMapper, reportVersionSequence, generationRequests);
    }

    @Test
    void generateReport_shouldWorkWithMissingModulesAndKeepStructuredJson() {
        RehabReportGenerateReqVO reqVO = new RehabReportGenerateReqVO();
        reqVO.setAssessmentId(20001L);
        reqVO.setRequestKey("019f1234-abcd-4abc-8abc-0123456789ab");
        when(generationRequests.fingerprint(eq(20001L), anyString(), eq("auto"), isNull())).thenReturn("SYNTHETIC_FINGERPRINT");

        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(assessmentRecordMapper.selectById(20001L)).thenReturn(RehabAssessmentRecordDO.builder()
                .id(20001L)
                .patientId(10001L)
                .episodeId(13001L)
                .assessmentType("initial")
                .build());
        when(patientMapper.selectById(10001L)).thenReturn(RehabPatientDO.builder()
                .id(10001L)
                .name("王小明")
                .chiefComplaint("跑跳后膝前侧不适")
                .build());
        when(episodeMapper.selectById(13001L)).thenReturn(RehabEpisodeDO.builder()
                .id(13001L)
                .patientId(10001L)
                .episodeNo("EP202603080001")
                .status("active")
                .build());
        when(moduleDataMapper.selectListByAssessmentId(20001L)).thenReturn(Collections.emptyList());
        when(reportVersionSequence.nextVersion(20001L)).thenReturn(1);
        doAnswer(invocation -> {
            RehabReportDO report = invocation.getArgument(0);
            report.setId(30001L);
            return 1;
        }).when(reportMapper).insert(any(RehabReportDO.class));
        when(reportMapper.selectById(30001L)).thenReturn(RehabReportDO.builder()
                .id(30001L)
                .assessmentId(20001L)
                .patientId(10001L)
                .build());

        RehabReportGenerateRespVO respVO = reportService.generateReport(reqVO, 1L);

        assertNotNull(respVO);
        assertEquals(30001L, respVO.getId());
        assertEquals(1, respVO.getReportVersion());

        ArgumentCaptor<RehabReportDO> captor = ArgumentCaptor.forClass(RehabReportDO.class);
        verify(reportMapper, atLeast(2)).updateById(captor.capture());
        List<RehabReportDO> updates = captor.getAllValues();
        assertTrue(updates.stream().anyMatch(item ->
                item.getReportJson() != null && item.getReportJson().contains("missingModules")));
        verify(assessmentOperationLogMapper).insert(any(RehabAssessmentOperationLogDO.class));
        verify(generationRequests).recordCompleted(eq(20001L), eq(1L), eq(reqVO.getRequestKey()),
                eq("SYNTHETIC_FINGERPRINT"), same(respVO));
    }

    @Test
    void generateReport_shouldExpandComprehensiveModulesAndDeferBinaryExport() throws Exception {
        RehabReportGenerateReqVO reqVO = new RehabReportGenerateReqVO();
        reqVO.setAssessmentId(20002L);

        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(assessmentRecordMapper.selectById(20002L)).thenReturn(RehabAssessmentRecordDO.builder()
                .id(20002L)
                .patientId(10001L)
                .episodeId(13001L)
                .assessmentType("comprehensive_assessment")
                .chiefFocus("动作控制")
                .build());
        when(patientMapper.selectById(10001L)).thenReturn(RehabPatientDO.builder()
                .id(10001L)
                .name("测试患者")
                .build());
        when(episodeMapper.selectById(13001L)).thenReturn(RehabEpisodeDO.builder()
                .id(13001L)
                .patientId(10001L)
                .episodeNo("EP-COMPREHENSIVE")
                .status("active")
                .build());
        when(moduleDataMapper.selectListByAssessmentId(20002L)).thenReturn(Collections.singletonList(
                RehabAssessmentModuleDataDO.builder()
                        .assessmentId(20002L)
                        .moduleType("comprehensive")
                        .moduleStatus("completed")
                        .sourceType("manual")
                        .dataJson("{\"selectedModules\":[\"fms\"],\"modules\":{\"fms\":{\"summary\":{\"totalScore\":16,\"asymmetryCount\":1,\"painDetected\":false,\"riskLevel\":\"normal\",\"conclusion\":\"髋稳定性需继续训练\"}}},\"summary\":{\"conclusion\":\"优先改善髋部控制\"}}")
                        .build()));
        when(reportVersionSequence.nextVersion(20002L)).thenReturn(1);
        doAnswer(invocation -> {
            RehabReportDO report = invocation.getArgument(0);
            report.setId(30002L);
            return 1;
        }).when(reportMapper).insert(any(RehabReportDO.class));
        when(reportMapper.selectById(30002L)).thenReturn(RehabReportDO.builder()
                .id(30002L)
                .assessmentId(20002L)
                .patientId(10001L)
                .build());

        reportService.generateReport(reqVO, 1L);

        ArgumentCaptor<RehabReportDO> captor = ArgumentCaptor.forClass(RehabReportDO.class);
        verify(reportMapper, atLeast(2)).updateById(captor.capture());
        RehabReportDO generated = captor.getAllValues().stream()
                .filter(item -> item.getReportJson() != null)
                .findFirst().orElseThrow(AssertionError::new);
        assertTrue(generated.getReportJson().contains("\"totalScore\":16"));
        assertTrue(generated.getReportJson().contains("\"fms\""));
        assertTrue(generated.getReportJson().contains("\"contentPolicy\":\"raw-data-only\""));
        assertTrue(generated.getReportJson().contains("\"adolescentProductionQuality\""));
        assertTrue(generated.getReportJson().contains("\"clinicalReady\":false"));
        assertFalse(generated.getReportJson().contains("优先改善髋部控制"));
        assertFalse(generated.getReportJson().contains("髋稳定性需继续训练"));

        assertNull(generated.getDocxPath());
        assertNull(generated.getPdfPath());

        RehabReportDO approvedReport = RehabReportDO.builder()
                .id(30002L)
                .patientId(10001L)
                .assessmentId(20002L)
                .reportNo("REP202608050002")
                .reportVersion(1)
                .reportStatus("approved")
                .reportJson(generated.getReportJson())
                .build();
        when(reportMapper.selectById(30002L)).thenReturn(approvedReport);
        byte[] docxBytes = reportService.exportDocx(30002L, 1L);
        assertTrue(docxBytes.length > 0);
        try (XWPFDocument document = new XWPFDocument(new ByteArrayInputStream(docxBytes))) {
            String text = document.getTables().stream().map(table -> table.getText())
                    .reduce("", (left, right) -> left + "\n" + right);
            // 53 counted fixed legacy template tables. Check actual recorded content instead.
            assertTrue(document.getParagraphs().stream().anyMatch(p -> p.getText().contains("FMS 动作评分")));
            assertTrue(document.getTables().stream().flatMap(t -> t.getRows().stream())
                    .anyMatch(row -> row.getTableCells().size()==2
                            && row.getCell(0).getText().contains("totalScore") && "16".equals(row.getCell(1).getText())));
            assertFalse(document.getParagraphs().stream().anyMatch(p -> p.getText().contains("YBT 下肢")));
            assertFalse(text.contains("髋稳定性需继续训练"));
        }
    }

    @Test
    void getReportPatientPage_shouldPageByPatientInsteadOfReport() {
        RehabReportPageReqVO reqVO = new RehabReportPageReqVO();
        reqVO.setPageNo(2);
        reqVO.setPageSize(10);
        reqVO.setKeyword("王");
        RehabReportPatientRespVO patient = new RehabReportPatientRespVO();
        patient.setPatientId(10001L);
        patient.setPatientNo("P202608050001");
        patient.setPatientName("王小明");
        patient.setAssessmentCount(2L);
        patient.setReportCount(3L);

        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(reportMapper.selectPatientCount(reqVO, null)).thenReturn(11L);
        when(reportMapper.selectPatientPage(reqVO, null, 10L, 10)).thenReturn(Collections.singletonList(patient));

        PageResult<RehabReportPatientRespVO> result = reportService.getReportPatientPage(reqVO, 1L);

        assertEquals(11L, result.getTotal());
        assertEquals(1, result.getList().size());
        assertEquals(10001L, result.getList().get(0).getPatientId());
        assertEquals(3L, result.getList().get(0).getReportCount());
    }

    @Test
    void generateReport_shouldDenyWhenTherapistHasNoPermission() {
        RehabReportGenerateReqVO reqVO = new RehabReportGenerateReqVO();
        reqVO.setAssessmentId(20001L);
        reqVO.setRequestKey("019f1234-abcd-4abc-8abc-0123456789ab");

        when(assessmentRecordMapper.selectById(20001L)).thenReturn(RehabAssessmentRecordDO.builder()
                .id(20001L)
                .patientId(10001L)
                .episodeId(13001L)
                .assessmentType("initial")
                .build());
        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(false);
        when(permissionApi.hasAnyRoles(99L, "tenant_admin")).thenReturn(false);
        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.REHAB_CLERK)).thenReturn(false);
        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.REHAB_CLINICAL_REVIEWER)).thenReturn(false);
        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.REHAB_THERAPIST)).thenReturn(false);
        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.TENANT_REHAB_THERAPIST)).thenReturn(false);

        ServiceException ex = assertThrows(ServiceException.class, () -> reportService.generateReport(reqVO, 99L));
        assertEquals(1_011_000_001, ex.getCode());
        verify(reportMapper, never()).insert(any(RehabReportDO.class));
        verifyNoInteractions(generationRequests, reportVersionSequence);
    }

    @Test
    void lockAndUnlock_shouldFollowPermissionRule() {
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(reportMapper.selectById(30001L)).thenReturn(RehabReportDO.builder()
                .id(30001L)
                .patientId(10001L)
                .assessmentId(20001L)
                .reportStatus("approved")
                .reportVersion(2)
                .build());

        RehabReportLockReqVO lockReqVO = new RehabReportLockReqVO();
        lockReqVO.setId(30001L);
        lockReqVO.setReason("测试锁版");
        reportService.lockReport(lockReqVO, 1L);
        verify(reportMapper, atLeastOnce()).updateById(argThat((RehabReportDO item) ->
                item.getId() != null && item.getId().equals(30001L) && "locked".equals(item.getReportStatus())));

        when(permissionApi.hasAnyRoles(99L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(false);
        RehabReportUnlockReqVO unlockReqVO = new RehabReportUnlockReqVO();
        unlockReqVO.setId(30001L);
        unlockReqVO.setReason("非管理员尝试");
        ServiceException ex = assertThrows(ServiceException.class, () -> reportService.unlockReport(unlockReqVO, 99L));
        assertEquals(PATIENT_NO_PERMISSION.getCode(), ex.getCode());
    }

    @Test
    void exportDocx_shouldRejectWhenStatusNotApproved() {
        when(permissionApi.hasAnyRoles(1L, RehabRoleCodeConstants.SUPER_ADMIN)).thenReturn(true);
        when(reportMapper.selectById(30002L)).thenReturn(RehabReportDO.builder()
                .id(30002L)
                .patientId(10001L)
                .assessmentId(20001L)
                .reportStatus("draft")
                .build());

        ServiceException ex = assertThrows(ServiceException.class, () -> reportService.exportDocx(30002L, 1L));
        assertEquals(REPORT_CAN_NOT_EXPORT.getCode(), ex.getCode());
    }

    @Test
    void emptySectionsAreExplicitlyMarkedAsIncompleteAndHtmlEscaped() {
        java.util.Map<String, Object> payload = new java.util.LinkedHashMap<>();
        payload.put("reportNo", "SYNTHETIC-001");
        payload.put("generatedAt", "2026-10-08");
        payload.put("contentPolicy", "raw-data-only");
        java.util.Map<String, Object> section = new java.util.LinkedHashMap<>();
        section.put("index", 13);
        section.put("title", "临床推理与假设");
        section.put("content", "");
        java.util.Map<String, Object> unsafe = new java.util.LinkedHashMap<>();
        unsafe.put("index", 14);
        unsafe.put("title", "合成测试");
        unsafe.put("content", "<script>alert(1)</script>");
        payload.put("sections", java.util.Arrays.asList(section, unsafe));
        String html = ReflectionTestUtils.invokeMethod(reportService, "buildHtml", payload);
        assertNotNull(html);
        assertTrue(html.contains("未形成有效或已审核的本章内容"));
        assertTrue(html.contains("不可直接作为专业评估终稿"));
        assertFalse(html.contains("<script>"));
        assertTrue(html.contains("&lt;script&gt;"));
    }

}
