package cn.iocoder.yudao.module.rehab.controller.admin.assessment.vo;

import lombok.Data;
import javax.validation.constraints.*;
import java.util.List;

@Data
public class RehabSfmaTransferReqVO {
    @NotNull @Positive
    private Long sourceAssessmentId;
    @NotBlank @Pattern(regexp = "[a-f0-9]{64}")
    private String sourceVersion;
    @NotNull @Size(min = 1, max = 100)
    private List<@NotBlank @Size(max = 200) String> findingIds;
}
