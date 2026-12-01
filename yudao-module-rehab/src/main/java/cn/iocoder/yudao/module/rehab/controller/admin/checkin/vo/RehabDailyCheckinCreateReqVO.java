package cn.iocoder.yudao.module.rehab.controller.admin.checkin.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import lombok.Data;
import lombok.EqualsAndHashCode;

@Schema(description = "管理后台 - 打卡创建 Request VO")
@Data
@EqualsAndHashCode(callSuper = true)
public class RehabDailyCheckinCreateReqVO extends RehabDailyCheckinBaseVO {
    private String clinicSessionKey;
    @javax.validation.constraints.Size(max=4000)
    private String patientFeedback;
}
