package cn.iocoder.yudao.module.rehab.controller.admin.patient;

import cn.iocoder.yudao.framework.apilog.core.annotation.ApiAccessLog;
import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.module.rehab.service.patient.RehabHealthIntakeService;
import lombok.Data;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;
import javax.annotation.Resource;
import javax.validation.Valid;
import javax.validation.constraints.NotNull;
import java.time.LocalDate;
import java.util.Map;
import static cn.iocoder.yudao.framework.common.pojo.CommonResult.success;
import static cn.iocoder.yudao.framework.security.core.util.SecurityFrameworkUtils.getLoginUserId;

@RestController
@RequestMapping("/rehab/patient/health-intake")
public class RehabHealthIntakeController {
    @Resource private RehabHealthIntakeService service;
    @GetMapping("/get")
    @PreAuthorize("@ss.hasPermission('rehab:patient:detail')")
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    public CommonResult<Map<String,Object>> get(@RequestParam("patientId") Long patientId){
        return success(service.get(patientId,getLoginUserId()));
    }
    @PostMapping("/save")
    @PreAuthorize("@ss.hasPermission('rehab:patient:update')")
    @ApiAccessLog(requestEnable=false,responseEnable=false)
    public CommonResult<Long> save(@Valid @RequestBody IntakeRequest r){
        return success(service.save(r.patientId,r.episodeId,r.visitDate,r.requestId,r.previousId,r.payload,getLoginUserId()));
    }
    @Data
    public static class IntakeRequest {
        @NotNull private Long patientId;
        private Long episodeId;
        @NotNull private LocalDate visitDate;
        @NotNull private String requestId;
        private Long previousId;
        @NotNull private Map<String,Object> payload;
    }
}
