package cn.iocoder.yudao.module.rehab.service.assessment;

import cn.hutool.crypto.digest.DigestUtil;
import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentModuleDataDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assessment.RehabAssessmentRecordDO;
import com.fasterxml.jackson.core.type.TypeReference;
import java.util.*;

/** Immutable selected observations. Never a diagnosis or exercise prescription. */
final class RehabSfmaTransfer {
    static final String FIELD = "source_transfer";
    private static final Set<String> ABNORMAL = new HashSet<>(Arrays.asList("DN", "FP", "DP"));
    private static final Set<String> SIDES = new HashSet<>(Arrays.asList("left", "right", "bilateral", "none"));
    private RehabSfmaTransfer() { }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : Collections.emptyMap();
    }
    private static List<?> list(Object value) {
        return value instanceof List ? (List<?>) value : Collections.emptyList();
    }
    private static String str(Object value) {
        return value instanceof String ? (String) value : "";
    }
    static Map<String, Object> payload(Object raw) {
        if (raw == null || "".equals(raw)) return new LinkedHashMap<>();
        if (raw instanceof String) {
            Map<String, Object> parsed = RehabAssessmentJson.read((String) raw, new TypeReference<Map<String, Object>>() {});
            return parsed == null ? new LinkedHashMap<>() : new LinkedHashMap<>(parsed);
        }
        if (!(raw instanceof Map)) throw new IllegalArgumentException("评估模块数据必须为对象");
        return new LinkedHashMap<>(map(raw));
    }
    static Map<String, Object> reference(String json) {
        return map(payload(json).get(FIELD));
    }
    static String version(RehabAssessmentRecordDO assessment, RehabAssessmentModuleDataDO module) {
        return DigestUtil.sha256Hex(JsonUtils.toJsonString(Arrays.asList(
                assessment.getId(), assessment.getPatientId(), assessment.getEpisodeId(),
                String.valueOf(assessment.getAssessmentDate()), module.getId(), module.getVersion(), module.getDataJson())));
    }
    static String key(Long sourceId, String version, Collection<String> ids) {
        return DigestUtil.sha256Hex(JsonUtils.toJsonString(Arrays.asList(sourceId, version, new TreeSet<>(ids))));
    }
    private static void add(Map<String, Map<String, Object>> output, String id, String movement,
                            String side, String classification, String observation) {
        if (!ABNORMAL.contains(classification) || !SIDES.contains(side)) return;
        Map<String, Object> finding = new LinkedHashMap<>();
        finding.put("id", id);
        finding.put("movement", movement);
        finding.put("side", side);
        finding.put("classification", classification);
        finding.put("observation", observation);
        if (output.putIfAbsent(id, finding) != null)
            throw new IllegalArgumentException("SFMA 发现标识重复，需先核对原记录");
    }
    private static String observation(Object... values) {
        List<String> out = new ArrayList<>();
        for (Object value : values) {
            String s = str(value);
            if (!s.trim().isEmpty()) out.add(s);
        }
        return String.join("；", new LinkedHashSet<>(out));
    }
    static Map<String, Map<String, Object>> findings(String json) {
        Map<String, Object> root = payload(json);
        Map<String, Object> sfma = root.get("sfma") instanceof Map ? map(root.get("sfma")) : root;
        Map<String, Map<String, Object>> output = new LinkedHashMap<>();
        Map<String, Object> top = map(sfma.get("top_tier"));
        top.forEach((code, value) -> {
            Map<String, Object> row = map(value);
            String movement = str(row.get("test_name_zh"));
            add(output, "top:" + code, movement.isEmpty() ? code : movement, str(row.get("side")),
                    str(row.get("classification")), observation(row.get("key_observation_note"),
                            row.get("movement_quality_note"), row.get("clinician_note"), row.get("rom_key_value")));
        });
        Map<String, Object> book = map(sfma.get("book_protocol"));
        if (!"sfma_book_cn".equals(book.get("protocol_id")) || !"2026.07".equals(book.get("protocol_version")))
            return output;
        map(book.get("workflows")).forEach((workflowCode, value) -> {
            // Legacy ODS is not a confirmed current ADDS protocol.
            if ("ods".equals(workflowCode)) return;
            Map<String, Object> workflow = map(value);
            if (Boolean.TRUE.equals(workflow.get("review_required"))) return;
            List<?> triggers = list(workflow.get("trigger_classifications"));
            if (triggers.isEmpty() || triggers.stream().anyMatch(t -> {
                Map<String, Object> trigger = map(t);
                return !Objects.equals(trigger.get("classification"),
                        map(top.get(str(trigger.get("test_code")))).get("classification"));
            })) return;
            for (Object item : list(workflow.get("steps"))) {
                Map<String, Object> step = map(item);
                if (!"completed".equals(step.get("status"))) continue;
                String code = str(step.get("test_code"));
                if (code.isEmpty()) continue;
                String label = str(workflow.get("workflow_name_zh")) + " / " + code;
                String prefix = "step:" + workflowCode + ":" + code + ":";
                add(output, prefix + "left", label, "left", str(step.get("left_classification")),
                        observation(step.get("left_value"), step.get("note")));
                add(output, prefix + "right", label, "right", str(step.get("right_classification")),
                        observation(step.get("right_value"), step.get("note")));
                add(output, prefix + "none", label, "none", str(step.get("classification")),
                        observation(step.get("value"), step.get("note")));
                if (Arrays.asList(step.get("classification"), step.get("left_classification"),
                        step.get("right_classification")).stream().anyMatch(c -> "FP".equals(c) || "DP".equals(c))) break;
            }
        });
        return output;
    }
    static Map<String, Object> snapshot(RehabAssessmentRecordDO assessment, RehabAssessmentModuleDataDO module,
                                         String version, Collection<String> ids) {
        if (!version(assessment, module).equals(version))
            throw new IllegalArgumentException("SFMA 原记录已变化，请重新读取并选择发现");
        if (ids == null || ids.isEmpty() || ids.size() > 100 || new HashSet<>(ids).size() != ids.size())
            throw new IllegalArgumentException("请选择不重复的 SFMA 发现");
        Map<String, Map<String, Object>> available = findings(module.getDataJson());
        List<Map<String, Object>> selected = new ArrayList<>();
        for (String id : new TreeSet<>(ids)) {
            Map<String, Object> finding = available.get(id);
            if (finding == null) throw new IllegalArgumentException("所选 SFMA 发现已不可用，请重新核对");
            selected.add(finding);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("source_assessment_id", assessment.getId());
        result.put("source_assessment_no", assessment.getAssessmentNo());
        result.put("source_module_id", module.getId());
        result.put("source_date", String.valueOf(assessment.getAssessmentDate()));
        result.put("source_version", version);
        result.put("transfer_key", key(assessment.getId(), version, ids));
        result.put("findings", selected);
        return result;
    }
    static boolean hasPendingReview(Object raw) {
        Map<String, Object> root = payload(raw);
        Map<String, Object> sfma = root.get("sfma") instanceof Map ? map(root.get("sfma")) : root;
        return map(map(sfma.get("book_protocol")).get("workflows")).values().stream()
                .anyMatch(w -> Boolean.TRUE.equals(map(w).get("review_required")));
    }
    static Object protectReference(Object raw, String previous, Map<String, Object> trusted) {
        Map<String, Object> incoming = payload(raw);
        Map<String, Object> original = previous == null ? Collections.emptyMap() : reference(previous);
        if (trusted != null) {
            if (!original.isEmpty()) throw new IllegalArgumentException("已有来源引用不可覆盖");
            incoming.put(FIELD, trusted);
        } else if (!original.isEmpty()) {
            incoming.put(FIELD, original);
        } else if (incoming.containsKey(FIELD)) {
            throw new IllegalArgumentException("SFMA 来源引用只能通过正式带入入口建立");
        }
        return incoming;
    }
}
