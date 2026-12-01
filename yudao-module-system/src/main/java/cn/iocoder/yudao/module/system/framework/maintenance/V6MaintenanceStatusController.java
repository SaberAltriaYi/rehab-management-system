package cn.iocoder.yudao.module.system.framework.maintenance;

import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import javax.annotation.security.PermitAll;
import javax.servlet.http.HttpServletRequest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/** Loopback-only, non-sensitive drain status for the local maintenance controller. */
@RestController
@RequestMapping("/internal/v6/maintenance")
@ConditionalOnExpression("'${REHAB_V6_GATE_ENABLED:false}' == 'true' or '${REHAB_MAINTENANCE_V2_ENABLED:false}' == 'true'")
public class V6MaintenanceStatusController {
    private final V6MaintenancePolicy policy;
    private final AtomicInteger writes;
    private final V6MaintenanceJobGate jobs;
    public V6MaintenanceStatusController(V6MaintenancePolicy policy,
                                         @Qualifier("v6ActiveMutations") AtomicInteger v6ActiveMutations,
                                         V6MaintenanceJobGate jobs) {
        this.policy=policy;this.writes=v6ActiveMutations;this.jobs=jobs;
    }
    @GetMapping({"/status","/local-status"})
    @PermitAll
    public Map<String,Object> status(HttpServletRequest request) {
        String remote=request.getRemoteAddr();
        if(!"127.0.0.1".equals(remote)&&!"::1".equals(remote)&&!"0:0:0:0:0:0:0:1".equals(remote))
            throw new org.springframework.web.server.ResponseStatusException(
                org.springframework.http.HttpStatus.NOT_FOUND);
        boolean local=request.getRequestURI().endsWith("/local-status");
        V6MaintenancePolicy.Snapshot state=local?policy.localCurrent():policy.current();
        Map<String,Object> result=new LinkedHashMap<>();
        result.put("schema",state.schema);
        result.put("deployment",state.deployment);
        result.put("mode",state.mode);
        result.put("trusted",state.trusted);
        result.put("revision",state.revision);
        result.put("digest",state.digest);
        result.put("operation_id",state.operationId);
        result.put("action",state.action);
        result.put("awaiting_coordinator",state.awaitingCoordinator);
        result.put("active_mutations",writes.get());
        result.put("active_jobs",jobs.active());
        result.put("scope",local?"LOCAL_EVIDENCE_ONLY":"EFFECTIVE_ADMISSION");
        result.put("observed_at_ms",System.currentTimeMillis());
        return result;
    }
}
