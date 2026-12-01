package cn.iocoder.yudao.module.system.controller.admin.saas;
import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.apilog.core.annotation.ApiAccessLog;
import cn.iocoder.yudao.module.system.service.saas.SaasStaffManagementService;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;
import org.springframework.http.ResponseEntity;
import javax.validation.Valid;
import javax.validation.constraints.*;
import java.util.*;

@RestController
@RequestMapping("/system/saas/staff")
@ConditionalOnProperty(name="yudao.deployment.mode",havingValue="saas")
@PreAuthorize("isAuthenticated()")
@org.springframework.validation.annotation.Validated
public class SaasStaffManagementController {
    private final SaasStaffManagementService service;
    public SaasStaffManagementController(SaasStaffManagementService service){this.service=service;}
    @GetMapping public CommonResult<List<Map<String,Object>>> list(@RequestParam(defaultValue="0") @Min(0) long afterId){return CommonResult.success(service.list(afterId));}
    @PostMapping("/role") @ApiAccessLog(requestEnable=false,responseEnable=false)
    public CommonResult<Boolean> role(@Valid @RequestBody RoleChange r){service.changeRole(r.userId,r.roleCode);return CommonResult.success(true);}
    @PostMapping("/disable") @ApiAccessLog(requestEnable=false,responseEnable=false)
    public CommonResult<Boolean> disable(@Valid @RequestBody Target r){service.disable(r.userId);return CommonResult.success(true);}
    public static class Target { @NotNull @Min(1) public Long userId; }
    public static class RoleChange extends Target { @NotBlank @Pattern(regexp="tenant_admin|tenant_rehab_therapist") public String roleCode; }
    @ExceptionHandler(AccessDeniedException.class)
    public ResponseEntity<CommonResult<Void>> denied(){return ResponseEntity.status(403).body(CommonResult.error(403,"人员操作未获允许，请核对机构、岗位及最后有效管理员保护"));}
    @ExceptionHandler(RuntimeException.class)
    public ResponseEntity<CommonResult<Void>> failed(){return ResponseEntity.status(400).body(CommonResult.error(400,"人员操作未完成，请刷新核对状态"));}
}
