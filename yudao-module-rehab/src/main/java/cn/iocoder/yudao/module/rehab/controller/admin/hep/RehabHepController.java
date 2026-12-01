package cn.iocoder.yudao.module.rehab.controller.admin.hep;

import cn.iocoder.yudao.framework.common.pojo.CommonResult;
import cn.iocoder.yudao.module.rehab.service.hep.RehabHepService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;

import javax.annotation.Resource;
import java.util.List;
import java.util.Map;

import static cn.iocoder.yudao.framework.common.pojo.CommonResult.success;
import static cn.iocoder.yudao.framework.security.core.util.SecurityFrameworkUtils.getLoginUserId;

@Tag(name = "管理后台 - HEP 家庭康复训练")
@RestController
@RequestMapping("/rehab/hep")
public class RehabHepController {

    @Resource
    private RehabHepService hepService;

    @GetMapping("/exercises")
    @Operation(summary = "获得经审核动作库")
    @PreAuthorize("@ss.hasPermission('rehab:hep:exercise:view')")
    public CommonResult<List<Map<String, Object>>> listExercises() {
        return success(hepService.listReviewedExercises());
    }

    @GetMapping("/exercises/pending-review")
    @Operation(summary = "获得待审核 Core 动作")
    @PreAuthorize("@ss.hasPermission('rehab:hep:exercise:review')")
    public CommonResult<List<Map<String, Object>>> listDraftExercises() {
        return success(hepService.listDraftExercises());
    }

    @PostMapping("/exercises")
    @Operation(summary = "创建动作库条目")
    @PreAuthorize("@ss.hasPermission('rehab:hep:exercise:create')")
    public CommonResult<Long> createExercise(@RequestBody Map<String, Object> body) {
        return success(hepService.createExercise(body, getLoginUserId()));
    }

    @PostMapping("/exercises/{id}/review")
    @Operation(summary = "审核动作库条目")
    @PreAuthorize("@ss.hasPermission('rehab:hep:exercise:review')")
    public CommonResult<Boolean> reviewExercise(@PathVariable("id") Long id) {
        hepService.reviewExercise(id, getLoginUserId());
        return success(true);
    }

    @GetMapping("/templates")
    @Operation(summary = "获得 HEP 训练模板")
    @PreAuthorize("@ss.hasPermission('rehab:hep:template:view')")
    public CommonResult<List<Map<String, Object>>> listTemplates() {
        return success(hepService.listTemplates());
    }

    @PostMapping("/templates")
    @Operation(summary = "创建 HEP 训练模板")
    @PreAuthorize("@ss.hasPermission('rehab:hep:template:create')")
    public CommonResult<Long> createTemplate(@RequestBody Map<String, Object> body) {
        return success(hepService.createTemplate(body, getLoginUserId()));
    }

    @PostMapping("/prescriptions")
    @Operation(summary = "创建 HEP 处方草稿")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:create')")
    public CommonResult<Long> createPrescription(@RequestBody Map<String, Object> body) {
        return success(hepService.createPrescription(body, getLoginUserId()));
    }

    @PostMapping("/prescriptions/{id}/issue")
    @Operation(summary = "审核并签发 HEP 处方")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:issue')")
    public CommonResult<Boolean> issuePrescription(@PathVariable("id") Long id,@RequestParam Long versionId) {
        hepService.issuePrescription(id,versionId,getLoginUserId());
        return success(true);
    }

    @GetMapping("/prescriptions")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:create') or @ss.hasPermission('rehab:hep:prescription:issue')")
    public CommonResult<List<Map<String,Object>>> prescriptions(@RequestParam Long patientId,@RequestParam Long episodeId) {
        return success(hepService.listPrescriptions(patientId,episodeId,getLoginUserId()));
    }
    @PostMapping("/prescriptions/{id}/submit")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:create')")
    public CommonResult<Boolean> submit(@PathVariable Long id,@RequestParam Long versionId) {
        hepService.submitPrescription(id,versionId,getLoginUserId());return success(true);
    }
    @PostMapping("/prescriptions/{id}/return")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:issue')")
    public CommonResult<Boolean> returnDraft(@PathVariable Long id,@RequestParam Long versionId,@RequestBody Map<String,String> body) {
        hepService.returnPrescription(id,versionId,getLoginUserId(),body.get("reason"));return success(true);
    }
    @PutMapping("/prescriptions/{id}")
    @PreAuthorize("@ss.hasPermission('rehab:hep:prescription:create')")
    public CommonResult<Long> revise(@PathVariable Long id,@RequestParam Long versionId,@RequestBody Map<String,Object> body) {
        return success(hepService.revisePrescription(id,versionId,getLoginUserId(),body));
    }
    @GetMapping("/reviewer-assignments")
    @PreAuthorize("@ss.hasPermission('rehab:patient:assign')")
    public CommonResult<List<Map<String,Object>>> reviewerAssignments(@RequestParam Long patientId) {
        return success(hepService.reviewerAssignments(patientId,getLoginUserId()));
    }
    @PostMapping("/reviewer-assignments")
    @PreAuthorize("@ss.hasPermission('rehab:patient:assign')")
    public CommonResult<Long> assignReviewer(@RequestParam Long patientId,@RequestParam(required=false) Long episodeId,@RequestParam Long reviewerUserId) {
        return success(hepService.assignReviewer(patientId,episodeId,reviewerUserId,getLoginUserId()));
    }
    @DeleteMapping("/reviewer-assignments/{id}")
    @PreAuthorize("@ss.hasPermission('rehab:patient:assign')")
    public CommonResult<Boolean> revokeReviewer(@PathVariable Long id,@RequestParam Long patientId) {
        hepService.revokeReviewer(patientId,id,getLoginUserId());return success(true);
    }

    @PutMapping("/feedback/{id}/review")
    @Operation(summary = "审核患者执行反馈并回传 Core")
    @PreAuthorize("@ss.hasPermission('rehab:hep:feedback:review')")
    public CommonResult<Boolean> reviewFeedback(@PathVariable("id") Long id,
                                                 @RequestBody(required = false) Map<String, Object> body) {
        String status = body == null ? "REVIEWED" : String.valueOf(body.getOrDefault("status", "REVIEWED"));
        hepService.reviewFeedback(id, getLoginUserId(), status);
        return success(true);
    }
}
