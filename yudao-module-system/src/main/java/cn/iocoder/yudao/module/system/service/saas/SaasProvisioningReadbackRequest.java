package cn.iocoder.yudao.module.system.service.saas;

/** Immutable application scope for a credential-free provisioning readback. */
public class SaasProvisioningReadbackRequest {
    public String idempotencyKey;
    public String tenantUuid;
    public long planId;
    public long packageId;
    public Integer seatLimit;
}
