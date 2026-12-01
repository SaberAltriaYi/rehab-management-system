package cn.iocoder.yudao.module.system.controller.admin.saas;

import cn.iocoder.yudao.framework.apilog.core.annotation.ApiAccessLog;
import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.tenant.core.aop.TenantIgnore;
import cn.iocoder.yudao.module.system.service.saas.UnifiedRegistrationService;
import cn.iocoder.yudao.module.system.service.saas.RuleAServiceReadback;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import javax.annotation.security.PermitAll;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;

@RestController @TenantIgnore
@RequestMapping("/system/saas/internal/rule-a")
@ConditionalOnProperty(name={"yudao.provisioning.enabled","yudao.provisioning.unified-registration-a-enabled"},havingValue="true")
public class UnifiedRegistrationController {
    private final UnifiedRegistrationService service;
    private final String token;
    private final RuleAServiceReadback services;
    public UnifiedRegistrationController(UnifiedRegistrationService service,RuleAServiceReadback services,@Value("${yudao.provisioning.token:}") String token){this.service=service;this.services=services;this.token=token;}
    private void require(String supplied) {
        if(token==null||token.length()<24||supplied==null||!MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8),supplied.getBytes(StandardCharsets.UTF_8)))
            throw new org.springframework.security.access.AccessDeniedException("INTERNAL_PROVISIONING_UNAUTHORIZED");
    }
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    @PostMapping("/credential-hash") @PermitAll
    public CommonResult<Map<String,Object>> credentialHash(@RequestHeader(value="X-Rehab-Provisioning-Token",required=false) String supplied,@RequestBody Map<String,Object> r){require(supplied);return CommonResult.success(service.credentialHash(r));}
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    @PostMapping("/prepare") @PermitAll
    public CommonResult<Map<String,Object>> prepare(@RequestHeader(value="X-Rehab-Provisioning-Token",required=false) String supplied,@RequestBody Map<String,Object> r){require(supplied);return CommonResult.success(services.reconcile(r,service.prepare(r),true));}
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    @PostMapping("/readback") @PermitAll
    public CommonResult<Map<String,Object>> readback(@RequestHeader(value="X-Rehab-Provisioning-Token",required=false) String supplied,@RequestBody Map<String,Object> r){require(supplied);return CommonResult.success(services.reconcile(r,service.readback(r),false));}
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    @PostMapping("/activate") @PermitAll
    public CommonResult<Map<String,Object>> activate(@RequestHeader(value="X-Rehab-Provisioning-Token",required=false) String supplied,@RequestBody Map<String,Object> r){require(supplied);Map<String,Object> before=services.reconcile(r,service.readback(r),false);if(!RuleAServiceReadback.allPrepared(before))return CommonResult.success(before);return CommonResult.success(services.reconcile(r,service.activate(r),false));}
    @ExceptionHandler(org.springframework.security.access.AccessDeniedException.class)
    public ResponseEntity<CommonResult<Void>> unauthorized(){return ResponseEntity.status(401).body(CommonResult.error(401,"INTERNAL_PROVISIONING_UNAUTHORIZED"));}
    @ExceptionHandler(RuntimeException.class)
    public ResponseEntity<CommonResult<Void>> failed(){return ResponseEntity.status(400).body(CommonResult.error(400,"CORE_RULE_A_REQUIRES_REVIEW"));}
}
