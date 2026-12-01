package cn.iocoder.yudao.module.system.controller.admin.saas;

import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.framework.apilog.core.annotation.ApiAccessLog;
import cn.iocoder.yudao.module.system.service.saas.StaffMobilePolicyService;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.*;
import javax.validation.Valid;
import javax.validation.constraints.*;

@RestController
@RequestMapping("/system/saas/staff-mobile")
@ConditionalOnProperty(name="yudao.deployment.mode",havingValue="saas")
@PreAuthorize("isAuthenticated()")
@Validated
public class StaffMobileSettingsController {
    private final StaffMobilePolicyService service;
    public StaffMobileSettingsController(StaffMobilePolicyService service){this.service=service;}
    @GetMapping("/channel")
    public CommonResult<Boolean> channel(){return CommonResult.success(service.isMobileChannel());}
    @GetMapping("/capability")
    public CommonResult<Boolean> capability(){return CommonResult.success(service.canManage());}
    @GetMapping
    public CommonResult<StaffMobilePolicyService.Settings> get(){return CommonResult.success(service.get());}
    @PutMapping @ApiAccessLog(requestEnable=false,responseEnable=false)
    public CommonResult<StaffMobilePolicyService.Settings> update(@Valid @RequestBody Update req) {
        return CommonResult.success(service.update(req.enabled,req.therapistAllowed,req.managerAllowed,req.expectedRevision));
    }
    public static class Update {
        @NotNull public Boolean enabled;
        @NotNull public Boolean therapistAllowed;
        @NotNull public Boolean managerAllowed;
        @NotNull @Min(0) public Long expectedRevision;
    }
}
