package cn.iocoder.yudao.module.system.controller.admin.saas;

import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.tenant.core.aop.TenantIgnore;
import cn.iocoder.yudao.module.system.service.saas.OwnerPermissionManagementService;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.annotation.security.PermitAll;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;

import static cn.iocoder.yudao.framework.common.pojo.CommonResult.success;

/**
 * Private Owner-to-Core permission management protocol. Distinct 32+ byte
 * machine identity from provisioning. No browser bearer, tenant choice, role
 * IDs or owner usernames are trusted from a Core browser session.
 */
@RestController
@TenantIgnore
@RequestMapping("/system/saas/internal/permissions")
@ConditionalOnProperty(name = "yudao.owner-permissions.enabled", havingValue = "true")
public class OwnerPermissionManagementController {
    private final OwnerPermissionManagementService service;
    private final String machineToken;
    private final boolean independentIdentityConfigured;

    public OwnerPermissionManagementController(OwnerPermissionManagementService service,
            @Value("${yudao.owner-permissions.token:}") String machineToken,
            @Value("${yudao.provisioning.token:}") String provisioningToken) {
        this.service=service;
        this.machineToken=machineToken;
        this.independentIdentityConfigured=machineToken!=null && machineToken.length()>=32 &&
                !machineToken.equals(provisioningToken);
    }
    public static final class Scope {
        public Long tenantId;
        public String tenantUuid;
        public String actor;
        public Map<String,Object> change;
        public String previewToken;
        public String operationId;
        public String requestId;
    }
    private void requireIdentity(String token) {
        if (!independentIdentityConfigured || token==null ||
                !MessageDigest.isEqual(machineToken.getBytes(StandardCharsets.UTF_8),
                        token.getBytes(StandardCharsets.UTF_8))) {
            throw new UnauthorizedMachine();
        }
    }
    private Scope requireScope(Scope request) {
        if (request==null || request.tenantId==null || request.tenantId<=0 ||
                request.tenantUuid==null || !request.tenantUuid.matches("[0-9a-f-]{36}") ||
                request.actor==null || !request.actor.matches("[a-zA-Z0-9._-]{4,40}")) {
            throw new OwnerPermissionManagementService.Fault("INVALID_PERMISSION_SCOPE");
        }
        return request;
    }
    private static final class UnauthorizedMachine extends RuntimeException {}

    @PostMapping("/snapshot")
    @PermitAll
    public CommonResult<Map<String,Object>> snapshot(
            @RequestHeader(value="X-Rehab-Owner-Permissions-Token",required=false) String token,
            @RequestBody Scope request) {
        requireIdentity(token);
        Scope scope=requireScope(request);
        return success(service.snapshot(scope.tenantId,scope.tenantUuid));
    }
    @PostMapping("/preview")
    @PermitAll
    public CommonResult<Map<String,Object>> preview(
            @RequestHeader(value="X-Rehab-Owner-Permissions-Token",required=false) String token,
            @RequestBody Scope request) {
        requireIdentity(token);
        Scope scope=requireScope(request);
        if (scope.change==null) throw new OwnerPermissionManagementService.Fault("INVALID_PREVIEW_REQUEST");
        return success(service.preview(scope.tenantId,scope.tenantUuid,scope.actor,scope.change));
    }
    @PostMapping("/commit")
    @PermitAll
    public CommonResult<Map<String,Object>> commit(
            @RequestHeader(value="X-Rehab-Owner-Permissions-Token",required=false) String token,
            @RequestBody Scope request) {
        requireIdentity(token);
        Scope scope=requireScope(request);
        return success(service.commit(scope.tenantId,scope.tenantUuid,scope.actor,scope.previewToken));
    }
    @PostMapping("/history")
    @PermitAll
    public CommonResult<Map<String,Object>> history(
            @RequestHeader(value="X-Rehab-Owner-Permissions-Token",required=false) String token,
            @RequestBody Scope request) {
        requireIdentity(token);
        Scope scope=requireScope(request);
        return success(service.history(scope.tenantId,scope.tenantUuid));
    }
    @PostMapping("/restore-preview")
    @PermitAll
    public CommonResult<Map<String,Object>> restorePreview(
            @RequestHeader(value="X-Rehab-Owner-Permissions-Token",required=false) String token,
            @RequestBody Scope request) {
        requireIdentity(token);
        Scope scope=requireScope(request);
        return success(service.restorePreview(scope.tenantId,scope.tenantUuid,scope.actor,
                scope.operationId,scope.requestId));
    }
    @ExceptionHandler(UnauthorizedMachine.class)
    public ResponseEntity<CommonResult<Void>> machineUnauthorized(UnauthorizedMachine ex) {
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                .body(CommonResult.error(401,"OWNER_PERMISSION_MACHINE_UNAUTHORIZED"));
    }
    @ExceptionHandler(OwnerPermissionManagementService.Fault.class)
    public ResponseEntity<CommonResult<Void>> permissionFault(OwnerPermissionManagementService.Fault ex) {
        String code=ex.getCode();
        HttpStatus status=code.contains("CONFLICT") || code.contains("MISMATCH") ||
                code.contains("DEPENDENT") || code.contains("SHARED") ||
                code.contains("EXPIRED") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
        return ResponseEntity.status(status).body(CommonResult.error(status.value(),code));
    }
}
