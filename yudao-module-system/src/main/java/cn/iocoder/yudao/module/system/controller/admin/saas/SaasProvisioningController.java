package cn.iocoder.yudao.module.system.controller.admin.saas;

import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.tenant.core.aop.TenantIgnore;
import cn.iocoder.yudao.module.system.service.saas.SaasProvisioningRequest;
import cn.iocoder.yudao.module.system.service.saas.SaasProvisioningReadbackRequest;
import cn.iocoder.yudao.module.system.service.saas.SaasEntitlementSyncRequest;
import cn.iocoder.yudao.module.system.service.saas.SaasProvisioningService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.bind.annotation.*;
import javax.annotation.security.PermitAll;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;

import static cn.iocoder.yudao.framework.common.pojo.CommonResult.success;

/** Machine-to-machine endpoint. Keep it disabled unless the private network token is configured. */
@RestController
@RequestMapping("/system/saas/internal")
@TenantIgnore
@ConditionalOnProperty(name = "yudao.provisioning.enabled", havingValue = "true")
public class SaasProvisioningController {
    private final SaasProvisioningService service;
    private final String provisioningToken;

    public SaasProvisioningController(SaasProvisioningService service,
                                      @Value("${yudao.provisioning.token:}") String provisioningToken) {
        this.service = service;
        this.provisioningToken = provisioningToken;
    }

    @PostMapping("/provisioning")
    @PermitAll
    public CommonResult<Map<String, Object>> provision(
            @RequestHeader(value = "X-Rehab-Provisioning-Token", required = false) String token,
            @RequestBody SaasProvisioningRequest request) {
        requireProvisioningToken(token);
        return success(service.provision(request));
    }

    @PostMapping("/provisioning/readback")
    @PermitAll
    public CommonResult<Map<String,Object>> readback(
            @RequestHeader(value = "X-Rehab-Provisioning-Token", required = false) String token,
            @RequestBody SaasProvisioningReadbackRequest request) {
        requireProvisioningToken(token);
        return success(service.readback(request));
    }

    @PostMapping("/entitlements/sync")
    @PermitAll
    public CommonResult<Map<String, Object>> syncEntitlements(
            @RequestHeader(value = "X-Rehab-Provisioning-Token", required = false) String token,
            @RequestBody SaasEntitlementSyncRequest request) {
        requireProvisioningToken(token);
        return success(service.syncEntitlements(request));
    }

    private void requireProvisioningToken(String token) {
        // Do not use an early-exit String comparison for a machine secret.
        // Keep the endpoint disabled when an explicit 24+ character token is
        // missing, even when the feature flag is mistakenly enabled.
        if (provisioningToken == null || provisioningToken.length() < 24 || token == null ||
                !MessageDigest.isEqual(provisioningToken.getBytes(StandardCharsets.UTF_8),
                        token.getBytes(StandardCharsets.UTF_8))) {
            throw new org.springframework.web.server.ResponseStatusException(HttpStatus.UNAUTHORIZED, "provisioning token invalid");
        }
    }

    /** Scope machine API errors locally instead of letting the global handler
     * transform missing tokens into HTTP 200 / generic business code 500. */
    @ExceptionHandler(ResponseStatusException.class)
    public ResponseEntity<CommonResult<Void>> unauthorized(ResponseStatusException error) {
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                .body(CommonResult.error(401, "INTERNAL_PROVISIONING_UNAUTHORIZED"));
    }

    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<CommonResult<Void>> invalidInput(IllegalArgumentException error) {
        return ResponseEntity.status(HttpStatus.BAD_REQUEST)
                .body(CommonResult.error(400, "INVALID_PROVISIONING_REQUEST"));
    }
}