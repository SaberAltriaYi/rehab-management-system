package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.common.enums.UserTypeEnum;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Component;
import java.util.*;

/** Server-owned marker travels in existing persisted OAuth scope fields.
 * Never trust a client scope to establish a mobile session. Policy changes
 * invalidate its revision, including disable/re-enable. All normal RBAC remains. */
@Component
public class StaffMobileSessionGuard {
    static final String PREFIX="__rehab_staff_mobile_v1:";
    private final StaffMobileIngress ingress;
    private final StaffMobilePolicyService policy;
    public StaffMobileSessionGuard(StaffMobileIngress ingress, StaffMobilePolicyService policy) {
        this.ingress=ingress; this.policy=policy;
    }
    private static AccessDeniedException denied(){return new AccessDeniedException("员工手机会话已失效，请联系机构负责人后重新登录");}
    private static boolean marker(String s){return s!=null && s.startsWith(PREFIX);}
    // Only selected Core routes are eligible for this first mobile release.
    // HEP/Motion standalone token/ticket issuance, bulk export, invitations,
    // external login providers and system-wide settings are excluded.
    static boolean routeAllowed(String method,String uri) {
        if(uri==null || !uri.startsWith("/admin-api/") || uri.contains("%") || uri.contains(";") || uri.contains("//")) return false;
        String path=uri.substring("/admin-api".length());
        if("GET".equals(method)) return path.matches("/system/auth/get-permission-info|/system/saas/staff|/system/saas/staff-mobile/(capability|channel)|/system/dict-data/(simple-list|list-all-simple)|/system/tenant/(get-id-by-name|get-by-website)|/system/user/(profile/get|simple-list)|/rehab/(patient|episode|assessment|plan|checkin|progress|task|report|reassessment-trigger)/(page|get)|/rehab/assessment/(module-data|sfma/protocol|attachments|operation-log)|/rehab/checkin/(unified-page|hep-event-detail|task-executions)|/rehab/patient/(assignment-history|health-intake/get)|/rehab/report/(patient-page|by-assessment|preview|version/page|audit-log)|/rehab/task/list-by-plan|/rehab/hep-bridge/patients/[0-9]+/(events|summary)|/rehab/dashboard/(summary|workload|risk|recent)|/rehab/hep-workspace/therapist/(session-feedback|compliance/[0-9]+)");
        if("POST".equals(method)) return path.matches("/system/auth/(login|logout|refresh-token)|/system/captcha/(get|check)|/system/saas/staff/(role|disable)|/rehab/assessment/module-data/save");
        if("PUT".equals(method)) return path.equals("/rehab/assessment/update");
        return false;
    }
    public List<String> issue(Long tenant,Long user,Integer type,String client,List<String> scopes) {
        if(scopes!=null && scopes.stream().anyMatch(StaffMobileSessionGuard::marker)) throw denied();
        if(!ingress.mobile()) return scopes;
        var req=StaffMobileIngress.currentRequest();
        if(!UserTypeEnum.ADMIN.getValue().equals(type) || !"default".equals(client)
                || req==null || !"/admin-api/system/auth/login".equals(req.getRequestURI())
                || (scopes!=null && !scopes.isEmpty())) throw denied();
        return List.of(PREFIX+policy.requireAllowed(tenant,user));
    }
    public void verify(Long tenant,Long user,Integer type,List<String> scopes, boolean refreshAsBearer) {
        List<String> marks=scopes==null?List.of():scopes.stream().filter(StaffMobileSessionGuard::marker).toList();
        boolean mobile=ingress.mobile();
        if(!mobile && marks.isEmpty()) return;
        var req=StaffMobileIngress.currentRequest();
        if(!mobile || req==null || !routeAllowed(req.getMethod(),req.getRequestURI()) || marks.size()!=1 || !UserTypeEnum.ADMIN.getValue().equals(type) || refreshAsBearer
                || !marks.get(0).equals(PREFIX+policy.requireAllowed(tenant,user))) throw denied();
    }
}
