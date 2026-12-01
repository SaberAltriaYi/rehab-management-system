package cn.iocoder.yudao.module.system.framework.maintenance;

import cn.iocoder.yudao.framework.security.core.LoginUser;
import cn.iocoder.yudao.framework.security.core.util.SecurityFrameworkUtils;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.nio.file.Path;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * MVC runs after Spring Security authentication. The identity used for TEST
 * comes ONLY from verified LoginUser tenant/userType/subject, not a header.
 * A controller-level guard also checks HEP machine event binding after machine
 * token validation; never trust the pre-controller request JSON for identity.
 */
@Configuration(proxyBeanMethods = false)
@ConditionalOnExpression("'${REHAB_V6_GATE_ENABLED:false}' == 'true' or '${REHAB_MAINTENANCE_V2_ENABLED:false}' == 'true'")
public class V6MaintenanceWebConfiguration implements WebMvcConfigurer {
    private static final Set<String> IDENTITY_ROUTES = Set.of(
            "/admin-api/system/auth/login",
            "/admin-api/system/auth/logout",
            "/admin-api/system/captcha/get",
            "/admin-api/system/captcha/check");
    private static final Set<String> READ_ONLY_POST = Set.of(
            // Owner uses POST for these scoped reads so tenant identity is never
            // placed in the URL. The controller still enforces machine identity
            // and the exact tenant ID + UUID. Never allow commit here.
            "/admin-api/system/saas/internal/permissions/snapshot",
            "/admin-api/system/saas/internal/permissions/history",
            "/admin-api/system/saas/internal/provisioning/readback",
            "/admin-api/system/saas/internal/rule-a/readback",
            "/admin-api/rehab/hep-bridge/internal/verify-binding",
            "/admin-api/rehab/hep-bridge/internal/patient-context",
            "/admin-api/rehab/hep-bridge/internal/invitation-preview",
            "/admin-api/rehab/hep-bridge/internal/prescriptions/export");
    private static final String EVENT_ROUTE = "/admin-api/rehab/hep-bridge/internal/events";
    private static final Set<String> PRE_EXISTING_MEMBER_SMS_AUTH = Set.of(
            "/app-api/member/auth/send-sms-code", "/app-api/member/auth/sms-login");
    private final V6MaintenancePolicy policy;
    private final AtomicInteger activeMutations = new AtomicInteger();
    private final AtomicInteger activeBackgroundJobs = new AtomicInteger();

    @Autowired
    public V6MaintenanceWebConfiguration(
            @Value("${REHAB_V6_GATE_DIRECTORY:}") String path,
            @Value("${REHAB_V6_GATE_PUBLIC_KEY_FILE:}") String publicKey,
            @Value("${REHAB_MAINTENANCE_V2_ENABLED:false}") boolean v2Enabled,
            @Value("${REHAB_MAINTENANCE_V2_DIRECTORY:}") String v2Directory,
            @Value("${REHAB_MAINTENANCE_V2_PUBLIC_KEY_FILE:}") String v2PublicKey,
            @Value("${REHAB_MAINTENANCE_V2_STATE_FILE:}") String v2StateFile,
            @Value("${REHAB_MAINTENANCE_V2_DEPLOYMENT:}") String v2Deployment) throws Exception {
        if (v2Enabled) {
            if (v2Directory.isBlank() || v2PublicKey.isBlank() ||
                    v2StateFile.isBlank() || v2Deployment.isBlank()) {
                throw new IllegalStateException("V2 enabled maintenance requires command, head, trusted key and local state");
            }
            policy = new V6MaintenancePolicy(Path.of(v2Directory), Path.of(v2PublicKey),
                    Path.of(v2StateFile), v2Deployment,true);
        } else if (path.isBlank() || publicKey.isBlank()) {
            throw new IllegalStateException("V6 enabled maintenance gate requires signed policy source");
        } else {
            policy = new V6MaintenancePolicy(Path.of(path), Path.of(publicKey));
        }
    }

    // Preserve the original test/source constructor while Spring uses the
    // explicitly injected V2-aware constructor above.
    public V6MaintenanceWebConfiguration(String path, String publicKey) throws Exception {
        this(path, publicKey, false, "", "", "", "");
    }

    @Bean public V6MaintenancePolicy v6MaintenancePolicy() {return policy;}
    @Bean public AtomicInteger v6ActiveMutations() {return activeMutations;}
    @Bean public AtomicInteger v6ActiveBackgroundJobs() {return activeBackgroundJobs;}
    @Bean public V6MaintenanceJobGate v6MaintenanceJobGate() {
        return new V6MaintenanceJobGate(policy,activeBackgroundJobs);
    }

    @Override public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override public boolean preHandle(HttpServletRequest req, HttpServletResponse res, Object handler)
                    throws java.io.IOException {
                if (!isMutation(req)) return true;
                String path = req.getRequestURI().substring(req.getContextPath().length());
                V6MaintenancePolicy.Snapshot state = policy.current();
                if (V6MaintenancePolicy.NORMAL.equals(state.mode)) {
                    return enterAfterRecheck(req,res,V6MaintenancePolicy.NORMAL,null,null);
                }
                // Login/CAPTCHA may perform *only authentication/audit* writes.
                // SMS-send, invite redemption, member auto-registration and
                // provisioning are NOT generic auth exceptions.
                if (IDENTITY_ROUTES.contains(path)) return true;
                // MemberAuthServiceImpl independently verifies the exact
                // pre-existing member_id and tenant against signed CORE_MEMBER
                // BEFORE SMS generation/OTP consumption. No implicit creation.
                if (V6MaintenancePolicy.TEST.equals(state.mode) &&
                        PRE_EXISTING_MEMBER_SMS_AUTH.contains(path)) return true;
                if ("POST".equals(req.getMethod()) && READ_ONLY_POST.contains(path)) return true;
                // Machine event is validated in controller using its authenticated
                // HEP token, clinical binding and signed tenant/patient/episode
                // exception. Only TEST can reach that controller.
                if (EVENT_ROUTE.equals(path) && V6MaintenancePolicy.TEST.equals(state.mode)) {
                    return enterAfterRecheck(req,res,V6MaintenancePolicy.TEST,null,null);
                }
                LoginUser principal = SecurityFrameworkUtils.getLoginUser();
                Long contextTenant = TenantContextHolder.getTenantId();
                boolean valid = principal != null && principal.getId() != null &&
                        principal.getTenantId() != null &&
                        principal.getTenantId().equals(contextTenant) &&
                        (principal.getVisitTenantId() == null ||
                         principal.getVisitTenantId().equals(principal.getTenantId())) &&
                        state.user(principal.getUserType() != null && principal.getUserType() == 1
                                        ? "CORE_MEMBER" : "CORE_ADMIN",
                                principal.getTenantId(), principal.getId());
                if (!valid) {
                    res.setStatus(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
                    res.setHeader("Cache-Control", "no-store");
                    res.setContentType("application/json;charset=UTF-8");
                    res.getWriter().write("{\"code\":503,\"msg\":\"维护期写入未获批准\"}");
                    return false;
                }
                return enterAfterRecheck(req,res,V6MaintenancePolicy.TEST,
                        principal.getUserType() != null && principal.getUserType() == 1
                                ? "CORE_MEMBER" : "CORE_ADMIN",
                        principal.getTenantId()+":"+principal.getId());
            }
            @Override public void afterCompletion(HttpServletRequest req,
                    HttpServletResponse res, Object handler, Exception ex) {
                if (Boolean.TRUE.equals(req.getAttribute("rehab.v6.mutation-entered"))) {
                    activeMutations.decrementAndGet();
                    req.removeAttribute("rehab.v6.mutation-entered");
                }
            }
        }).addPathPatterns("/**").order(-1000);
    }

    /**
     * Count first, then re-read the signed policy. A concurrent transition to
     * FROZEN cannot admit a request that only observed the previous mode.
     * The operator confirms freeze only after every service reports this
     * counter at zero, so requests admitted before the signed transition drain.
     */
    private boolean enterAfterRecheck(HttpServletRequest req,HttpServletResponse res,
                                      String expectedMode,String group,String subject) throws java.io.IOException {
        activeMutations.incrementAndGet();
        V6MaintenancePolicy.Snapshot latest=policy.current();
        boolean valid=expectedMode.equals(latest.mode);
        if(valid && group!=null) {
            String[] parts=subject.split(":",2);
            valid=parts.length==2 && latest.user(group,Long.parseLong(parts[0]),Long.parseLong(parts[1]));
        }
        if(!valid) {
            activeMutations.decrementAndGet();
            res.setStatus(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
            res.setHeader("Cache-Control","no-store");
            res.setContentType("application/json;charset=UTF-8");
            res.getWriter().write("{\"code\":503,\"msg\":\"维护期写入未获批准\"}");
            return false;
        }
        req.setAttribute("rehab.v6.mutation-entered",Boolean.TRUE);
        return true; // Original @PreAuthorize, clinical review and RBAC still apply.
    }

    private static boolean isMutation(HttpServletRequest request) {
        // These GET exports generate/cache files and update report/audit
        // rows. They are not an archived-original read-only contract.
        String path=request.getRequestURI().substring(request.getContextPath().length());
        if(Set.of("GET","HEAD").contains(request.getMethod()) &&
                Set.of("/admin-api/rehab/report/export-docx","/admin-api/rehab/report/export-pdf").contains(path)) return true;
        return !Set.of("GET", "HEAD", "OPTIONS", "TRACE").contains(request.getMethod());
    }
}
