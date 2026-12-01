package cn.iocoder.yudao.module.system.framework.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.framework.tenant.core.job.TenantJobExecutionGuard;
import cn.iocoder.yudao.module.system.service.saas.SaasTenantAccessService;
import cn.iocoder.yudao.module.system.service.saas.SaasPlatformAuthority;
import cn.iocoder.yudao.module.system.framework.maintenance.V6MaintenancePolicy;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.*;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.core.env.Environment;
import java.util.Objects;

@Configuration(proxyBeanMethods=false)
@ConditionalOnProperty(name="yudao.deployment.mode",havingValue="saas")
public class SaasAccessConfiguration {
    public SaasAccessConfiguration(Environment environment) {
        if (!environment.getProperty("yudao.tenant.enable",Boolean.class,false)
                || environment.getProperty("yudao.license.enforce",Boolean.class,false)) {
            throw new IllegalStateException("SaaS requires tenant isolation and cannot run with Enterprise license enforcement");
        }
    }
    @Bean public FilterRegistrationBean<SaasAccessFilter> saasAccessFilter(
            SaasTenantAccessService tenants,SaasPlatformAuthority platform) {
        FilterRegistrationBean<SaasAccessFilter> bean=new FilterRegistrationBean<>();
        bean.setFilter(new SaasAccessFilter(tenants,platform));
        bean.setOrder(-97);
        bean.addUrlPatterns("/admin-api/*","/app-api/*");
        return bean;
    }
    @Bean @Primary public TenantJobExecutionGuard saasTenantJobGuard(
            SaasTenantAccessService tenants, ObjectProvider<V6MaintenancePolicy> maintenance) {
        return tenantId -> {
            V6MaintenancePolicy gate = maintenance.getIfAvailable();
            if (gate != null && !V6MaintenancePolicy.NORMAL.equals(gate.current().mode)) {
                // There is no authenticated human in a scheduled task. Even
                // during TEST, queued work waits until explicit NORMAL.
                throw new IllegalStateException("maintenance: tenant job dispatch frozen");
            }
            if (tenantId==null || !Objects.equals(tenantId,TenantContextHolder.getTenantId()))
                throw new IllegalStateException("SaaS job tenant context mismatch");
            tenants.requireCurrentTenant();
        };
    }
}
