package cn.iocoder.yudao.module.rehab.service.motion;

import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.attribute.PosixFilePermission;
import java.math.BigDecimal;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * Parses an ACTUAL HTTP 200 result obtained from the real Python engine using
 * a disposable, generated OpenCap-like ZIP. Never accesses a real patient.
 * Explicit opt-in; the evidence JSON lives outside the source checkout.
 */
class L7RealEngineHttpInteropTest {
    @Test
    @SuppressWarnings("unchecked")
    void realHttpEngineResponseMapsToReviewableBackendRows() throws Exception {
        String file = System.getenv("REHAB_L7_SYNTHETIC_ENGINE_HTTP_RESULT");
        assumeTrue(file != null && !file.isEmpty(), "real synthetic engine HTTP evidence not supplied");
        Path source = Paths.get(file).toRealPath();
        String evidenceRoot = System.getenv("REHAB_L7_SYNTHETIC_ENGINE_EVIDENCE_ROOT");
        if (evidenceRoot == null || evidenceRoot.isBlank()) {
            // Preserve the original historical evidence contract.
            assertTrue(source.toString().contains("/validation-evidence/2026-10-10/l7-integration-tests/"),
                    "only private isolated evidence accepted");
        } else {
            Path root = Paths.get(evidenceRoot).toRealPath();
            assertEquals(Paths.get(evidenceRoot).toAbsolutePath().normalize(), root,
                    "evidence root must be canonical, not a symlink");
            assertEquals(Paths.get(file).toAbsolutePath().normalize(), source,
                    "response must be canonical, not a symlink");
            assertTrue(root.toString().contains("/validation-evidence/"));
            assertEquals(root, source.getParent(), "response must be inside the explicit private root");
            assertTrue(Files.isDirectory(root) && Files.isRegularFile(source));
            assertEquals(Files.getOwner(root), Files.getOwner(source));
            Set<PosixFilePermission> forbidden = Set.of(
                    PosixFilePermission.GROUP_READ, PosixFilePermission.GROUP_WRITE,
                    PosixFilePermission.GROUP_EXECUTE, PosixFilePermission.OTHERS_READ,
                    PosixFilePermission.OTHERS_WRITE, PosixFilePermission.OTHERS_EXECUTE);
            assertTrue(Collections.disjoint(Files.getPosixFilePermissions(root), forbidden));
            assertTrue(Collections.disjoint(Files.getPosixFilePermissions(source), forbidden));
        }
        assertTrue(Files.size(source) > 100 && Files.size(source) < 2_000_000);
        byte[] raw = Files.readAllBytes(source);
        if (evidenceRoot != null && !evidenceRoot.isBlank()) {
            String expectedSha = System.getenv("REHAB_L7_SYNTHETIC_ENGINE_HTTP_RESULT_SHA256");
            assertNotNull(expectedSha, "explicit evidence requires a response digest");
            assertTrue(expectedSha.matches("[a-f0-9]{64}"));
            assertEquals(expectedSha, HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(raw)));
        }
        String json = new String(raw, StandardCharsets.UTF_8);
        assertFalse(json.contains("patient-zhang-san"), "synthetic source identity must be redacted");
        assertFalse(json.contains("someone@example.com"), "synthetic email must be redacted");
        Map<String, Object> response = JsonUtils.parseObject(json, Map.class);
        assertEquals("motion-result/1.0.0", response.get("schema_version"));
        MotionResultMapper.Mapped mapped = MotionResultMapper.map(response, 991100L, 1,
                Collections.singletonMap("ds1", 991101L));
        assertEquals("pass", mapped.getSessionQualityStatus());
        assertEquals("motion-result/1.0.0", mapped.getSchemaVersion());
        assertNotNull(mapped.getTrialUpdates().get("ds1"));
        assertEquals(Long.valueOf(991101L), mapped.getTrialUpdates().get("ds1").getId());
        assertEquals("pass", mapped.getTrialUpdates().get("ds1").getQcStatus());
        assertFalse(mapped.getMetrics().isEmpty(), "HTTP engine output must contain actual computed metrics");
        assertFalse(mapped.getScores().isEmpty(), "reviewable score rows must exist");
        mapped.getScores().forEach(score -> assertNull(score.getFinalScore(),
                "engine cannot bypass therapist approval by setting final score"));
        mapped.getMetrics().forEach(metric -> assertEquals(Integer.valueOf(1), metric.getAnalysisRevision()));
        if (evidenceRoot != null && !evidenceRoot.isBlank()) {
            assertEquals("motion-engine/1.0.0", mapped.getEngineVersion());
            assertEquals("motion-rules/1.0.0", mapped.getRuleVersion());
            assertEquals(Set.of("ds1"), mapped.getTrialUpdates().keySet());
            assertEquals(Integer.valueOf(2), mapped.getTrialUpdates().get("ds1").getRepCount());
            assertEquals(0, new BigDecimal("6").compareTo(mapped.getTrialUpdates().get("ds1").getDurationS()));
            List<Map<String, Object>> trials = (List<Map<String, Object>>) response.get("trials");
            assertEquals(1, trials.size());
            assertEquals("ds1", trials.get(0).get("trial_key"));
            List<Map<String, Object>> rawMetrics = (List<Map<String, Object>>) trials.get(0).get("metrics");
            assertEquals(rawMetrics.size(), mapped.getMetrics().size());
            for (int i = 0; i < rawMetrics.size(); i++) {
                Map<String, Object> input = rawMetrics.get(i);
                var row = mapped.getMetrics().get(i);
                assertEquals(Long.valueOf(991100L), row.getAssessmentId());
                assertEquals(Long.valueOf(991101L), row.getTrialId());
                assertEquals(input.get("id"), row.getMetricKey());
                assertEquals(input.get("code"), row.getCode());
                assertEquals(input.get("side"), row.getSide());
                assertEquals(input.get("unit"), row.getUnit());
                if (input.get("value") == null) {
                    assertNull(row.getValueNum());
                } else {
                    assertEquals(0, new BigDecimal(input.get("value").toString())
                            .setScale(6, java.math.RoundingMode.HALF_UP).compareTo(row.getValueNum()));
                }
            }
            var kneePeaks = mapped.getMetrics().stream()
                    .filter(m -> Set.of("knee_angle_r.peak", "knee_angle_l.peak").contains(m.getCode()))
                    .toList();
            assertEquals(4, kneePeaks.size());
            kneePeaks.forEach(m -> {
                assertEquals("deg", m.getUnit());
                assertEquals(0, new BigDecimal("124.672").compareTo(m.getValueNum()));
            });
            mapped.getScores().forEach(score -> {
                assertEquals(Long.valueOf(991100L), score.getAssessmentId());
                assertEquals(Integer.valueOf(1), score.getAnalysisRevision());
                assertNull(score.getFinalStatus(), "mapper does not assign clinical review status");
                assertNull(score.getReviewedUserId());
                assertNull(score.getReviewedTime());
            });
            // The actual writer calls this pure merge before inserting new
            // rows. Verify that step, not an imagined database write.
            MotionScoreRules.MergePlan plan = MotionScoreRules.merge(Collections.emptyList(), mapped.getScores());
            assertEquals(mapped.getScores().size(), plan.inserts.size());
            assertTrue(plan.updates.isEmpty());
            assertTrue(plan.deletes.isEmpty());
            plan.inserts.forEach(score -> {
                assertEquals("pending", score.getFinalStatus());
                assertNull(score.getFinalScore());
                assertNull(score.getReviewedUserId());
            });
            assertTrue(mapped.getScores().stream().anyMatch(score ->
                    "FMS_DEEP_SQUAT".equals(score.getTestCode())
                            && "pending_manual".equals(score.getSystemStatus())));
            System.out.printf("actual response mapped: trials=%d metrics=%d rules=%d scores=%d; "
                    + "revision=1; final scores pending therapist review%n",
                    mapped.getTrialUpdates().size(), mapped.getMetrics().size(),
                    mapped.getRuleResults().size(), mapped.getScores().size());
        }
    }
}
