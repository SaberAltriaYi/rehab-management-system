package cn.iocoder.yudao.module.system.service.saas;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import javax.servlet.*;
import javax.servlet.http.*;
import java.io.IOException;

/** Covers even permitAll paths, before the normal security filter.
 * Binding is request-scoped; no trusted marker is copied to async jobs. */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 30)
public class StaffMobileIngressFilter extends OncePerRequestFilter {
    private final StaffMobileIngress ingress;
    public StaffMobileIngressFilter(StaffMobileIngress ingress){this.ingress=ingress;}
    @Override protected void doFilterInternal(HttpServletRequest req,HttpServletResponse res,FilterChain chain)
            throws ServletException,IOException {
        StaffMobileIngress.bind(req);
        try {
            try {
                if(ingress.mobile(req) && !StaffMobileSessionGuard.routeAllowed(req.getMethod(),req.getRequestURI()))
                    throw new AccessDeniedException("员工手机入口暂不支持该操作");
            } catch(AccessDeniedException e) {
                res.setStatus(403);res.setHeader("Cache-Control","no-store");
                res.setContentType("application/json;charset=UTF-8");
                res.getWriter().write("{\"code\":403,\"msg\":\"员工手机入口未获允许或暂不支持该操作，请在电脑端办理\"}");
                return;
            }
            chain.doFilter(req,res);
        } finally { StaffMobileIngress.clear(); }
    }
}
