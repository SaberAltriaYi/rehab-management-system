package cn.iocoder.yudao.module.system.enums.permission;

import cn.iocoder.yudao.framework.common.util.object.ObjectUtils;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * 角色标识枚举
 */
@Getter
@AllArgsConstructor
public enum RoleCodeEnum {

    SUPER_ADMIN("super_admin", "超级管理员"),
    TENANT_ADMIN("tenant_admin", "机构管理员"),
    REHAB_THERAPIST("rehab_therapist", "康复治疗师（历史角色，仅兼容既有账号）"),
    TENANT_REHAB_THERAPIST("tenant_rehab_therapist", "康复治疗师"),
    REHAB_CLINICAL_REVIEWER("tenant_rehab_clinical_reviewer", "临床审核人"),
    REHAB_HEP_AUTHOR("tenant_rehab_hep_author", "家庭训练业务人员"),
    CRM_ADMIN("crm_admin", "CRM 管理员"); // CRM 系统专用
    ;

    /**
     * 角色编码
     */
    private final String code;
    /**
     * 名字
     */
    private final String name;

    public static boolean isSuperAdmin(String code) {
        return ObjectUtils.equalsAny(code, SUPER_ADMIN.getCode());
    }

}
