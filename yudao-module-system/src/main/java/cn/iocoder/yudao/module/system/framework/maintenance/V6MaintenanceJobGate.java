package cn.iocoder.yudao.module.system.framework.maintenance;

import java.util.concurrent.atomic.AtomicInteger;

/** Shared fail-closed admission/drain counter for Core scheduled writers. */
public final class V6MaintenanceJobGate {
    private final V6MaintenancePolicy policy;
    private final AtomicInteger active;
    public V6MaintenanceJobGate(V6MaintenancePolicy policy,AtomicInteger active) {
        this.policy=policy;this.active=active;
    }
    public boolean beginNormal() {
        if(!V6MaintenancePolicy.NORMAL.equals(policy.current().mode))return false;
        active.incrementAndGet();
        if(!V6MaintenancePolicy.NORMAL.equals(policy.current().mode)) {
            active.decrementAndGet();
            return false;
        }
        return true;
    }
    public void end() {active.decrementAndGet();}
    public int active() {return active.get();}
}
