package cn.iocoder.yudao.module.system.controller.admin.saas;

import cn.iocoder.yudao.module.system.service.saas.OwnerPermissionManagementService;
import org.junit.jupiter.api.Test;
import java.util.Map;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class OwnerPermissionMachineIdentityTest {
    private static final String PERMISSION="synthetic-permission-token-0123456789";
    private static final String PROVISION="synthetic-provision-token-0123456789";
    private OwnerPermissionManagementController.Scope scope() {
        OwnerPermissionManagementController.Scope s=new OwnerPermissionManagementController.Scope();
        s.tenantId=162L;
        s.tenantUuid="12345678-1234-4234-8234-123456789abc";
        s.actor="synthetic-owner";
        return s;
    }
    @Test void missingWrongShortOrReusedMachineIdentityNeverCallsService() {
        OwnerPermissionManagementService service=mock(OwnerPermissionManagementService.class);
        OwnerPermissionManagementController controller=new OwnerPermissionManagementController(service,PERMISSION,PROVISION);
        assertThrows(RuntimeException.class,()->controller.snapshot(null,scope()));
        assertThrows(RuntimeException.class,()->controller.snapshot(PROVISION,scope()));
        assertThrows(RuntimeException.class,()->new OwnerPermissionManagementController(service,PROVISION,PROVISION).snapshot(PROVISION,scope()));
        assertThrows(RuntimeException.class,()->new OwnerPermissionManagementController(service,"short",PROVISION).snapshot("short",scope()));
        verifyNoInteractions(service);
    }
    @Test void distinctMachineIdentityReachesExactScopeAndInvalidScopeDoesNot() {
        OwnerPermissionManagementService service=mock(OwnerPermissionManagementService.class);
        OwnerPermissionManagementController controller=new OwnerPermissionManagementController(service,PERMISSION,PROVISION);
        OwnerPermissionManagementController.Scope scope=scope();
        when(service.snapshot(scope.tenantId,scope.tenantUuid)).thenReturn(Map.of("tenantId",scope.tenantId));
        assertEquals(0,controller.snapshot(PERMISSION,scope).getCode());
        verify(service).snapshot(scope.tenantId,scope.tenantUuid);
        scope.tenantUuid="invalid";
        assertThrows(OwnerPermissionManagementService.Fault.class,()->controller.snapshot(PERMISSION,scope));
        verifyNoMoreInteractions(service);
    }
}
