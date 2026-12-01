package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.module.system.service.permission.PermissionService;
import cn.iocoder.yudao.module.system.service.permission.RoleService;
import cn.iocoder.yudao.module.system.service.tenant.TenantPackageService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.lang.reflect.Method;
import java.time.Instant;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class OwnerPermissionManagementServiceTest {
    private final JdbcTemplate jdbc=mock(JdbcTemplate.class);
    private final TenantPackageService packages=mock(TenantPackageService.class);
    private final PermissionService permissions=mock(PermissionService.class);
    private OwnerPermissionManagementService service;
    private final String uuid=UUID.randomUUID().toString();
    private final long tenantId=9990L;

    @BeforeEach void init() {
        service=new OwnerPermissionManagementService(jdbc,new ObjectMapper(),packages,permissions,mock(RoleService.class));
        ReflectionTestUtils.setField(service,"machineSecret","synthetic-qa-only-32-byte-signing-key-secret");
    }

    private String signedCommand(long issuedAt) throws Exception {
        Map<String,Object> cmd=new HashMap<>();
        cmd.put("tenantId",tenantId);
        cmd.put("tenantUuid",uuid);
        cmd.put("actor","syntheticowner");
        cmd.put("requestId",UUID.randomUUID().toString());
        cmd.put("version","v1");
        cmd.put("menuIds",Collections.singletonList(9700));
        cmd.put("staffChanges",Collections.emptyList());
        cmd.put("issuedAt",issuedAt);
        Method signer=OwnerPermissionManagementService.class.getDeclaredMethod("issue",Map.class);
        signer.setAccessible(true);
        return (String)signer.invoke(service,cmd);
    }

    @Test void rejectsExpiredSignedPreviewBeforeAnyCorePermissionMutation() throws Exception {
        String preview=signedCommand(Instant.now().getEpochSecond()-125);
        when(jdbc.queryForList(
                "SELECT id FROM system_tenant WHERE id=? AND tenant_uuid=? AND deleted=b'0' FOR UPDATE",
                tenantId,uuid)).thenReturn(Collections.singletonList(Collections.singletonMap("id",tenantId)));
        OwnerPermissionManagementService.Fault failure=assertThrows(
                OwnerPermissionManagementService.Fault.class,
                ()->service.commit(tenantId,uuid,"syntheticowner",preview));
        assertEquals("PREVIEW_EXPIRED",failure.getCode());
        verifyNoInteractions(packages,permissions);
    }

    @Test void rejectsTamperedTokenWithoutCoreSqlOrGrant() throws Exception {
        String token=signedCommand(Instant.now().getEpochSecond());
        char replacement=token.charAt(token.length()-1)=='A'?'B':'A';
        String tampered=token.substring(0,token.length()-1)+replacement;
        OwnerPermissionManagementService.Fault failure=assertThrows(
                OwnerPermissionManagementService.Fault.class,
                ()->service.commit(tenantId,uuid,"syntheticowner",tampered));
        assertEquals("INVALID_PREVIEW_TOKEN",failure.getCode());
        verifyNoInteractions(jdbc,packages,permissions);
    }

    @Test void rejectsTokenMovedBetweenUsersOrTenantsBeforeSql() throws Exception {
        String token=signedCommand(Instant.now().getEpochSecond());
        assertEquals("PREVIEW_SCOPE_MISMATCH",assertThrows(
                OwnerPermissionManagementService.Fault.class,
                ()->service.commit(tenantId,uuid,"anotherowner",token)).getCode());
        assertEquals("PREVIEW_SCOPE_MISMATCH",assertThrows(
                OwnerPermissionManagementService.Fault.class,
                ()->service.commit(tenantId+1,uuid,"syntheticowner",token)).getCode());
        verifyNoInteractions(jdbc,packages,permissions);
    }

    @Test void hepReadinessSeparatesPackageAndIndependentClinicalRole() {
        Set<String> author = Set.of("rehab:hep:workspace:view","rehab:hep:exercise:view",
                "rehab:hep:prescription:create","rehab:hep:feedback:review","rehab:patient:app-invite");
        Set<String> reviewer = Set.of("rehab:hep:workspace:view","rehab:hep:exercise:view",
                "rehab:hep:prescription:issue");
        Set<String> all = new java.util.HashSet<>(author);
        all.addAll(reviewer);
        assertEquals("CORE_MODULE_MISSING", OwnerPermissionManagementService.hepReadiness(
                Collections.emptySet(),Collections.emptySet(),Collections.emptySet(),
                Collections.emptyMap(),Collections.emptyMap(),1).get("status"));
        assertEquals("PACKAGE_REQUIRED", OwnerPermissionManagementService.hepReadiness(
                all,Collections.emptySet(),Collections.emptySet(),
                Collections.emptyMap(),Collections.emptyMap(),1).get("status"));
        assertEquals("SHARED_PACKAGE", OwnerPermissionManagementService.hepReadiness(
                all,Collections.emptySet(),Collections.emptySet(),
                Collections.emptyMap(),Collections.emptyMap(),2).get("status"));
        assertEquals("THERAPIST_REQUIRED", OwnerPermissionManagementService.hepReadiness(
                all,all,all,Collections.emptyMap(),Collections.singletonMap(2L,reviewer),1).get("status"));
        assertEquals("INDEPENDENT_REVIEWER_REQUIRED", OwnerPermissionManagementService.hepReadiness(
                all,all,all,Collections.singletonMap(1L,author),Collections.singletonMap(1L,reviewer),1).get("status"));
        assertEquals("READY_FOR_ASSIGNMENT", OwnerPermissionManagementService.hepReadiness(
                all,all,all,Collections.singletonMap(1L,author),Collections.singletonMap(2L,reviewer),1).get("status"));
        verifyNoInteractions(jdbc,packages,permissions);
    }
    @Test void ceilingRequiresExactTenantUuidPackageAndPlanApproval() {
        String query="SELECT menu_ids FROM rehab_owner_permission_ceiling WHERE tenant_id=? AND tenant_uuid=? "+
                "AND package_id=? AND plan_id=? AND active=1 AND approval_ref<>'' AND approved_at<=CURRENT_TIMESTAMP";
        when(jdbc.queryForList(query,tenantId,uuid,114L,2L))
                .thenReturn(Collections.singletonList(Collections.singletonMap("menu_ids","[9700,98910]")));
        Set<Long> baseline=Set.of(9700L);
        assertEquals(Set.of(9700L,98910L),service.approvedCeiling(tenantId,uuid,114L,2L,baseline));
        assertEquals(baseline,service.approvedCeiling(tenantId+1,uuid,114L,2L,baseline));
        assertEquals(baseline,service.approvedCeiling(tenantId,UUID.randomUUID().toString(),114L,2L,baseline));
        assertEquals(baseline,service.approvedCeiling(tenantId,uuid,115L,2L,baseline));
        assertEquals(baseline,service.approvedCeiling(tenantId,uuid,114L,3L,baseline));
        assertEquals(Set.of(9700L),baseline);
        verifyNoInteractions(packages,permissions);
    }
    @Test void serviceReadinessRejectsOrphanAndDisabledAncestorWithoutGranting() throws Exception {
        Class<?> type=Class.forName(OwnerPermissionManagementService.class.getName()+"$State");
        java.lang.reflect.Constructor<?> ctor=type.getDeclaredConstructor();ctor.setAccessible(true);
        Object state=ctor.newInstance();
        Map<Long,cn.iocoder.yudao.module.system.dal.dataobject.permission.MenuDO> menus=new java.util.TreeMap<>();
        Set<Long> selected=new java.util.TreeSet<>();
        String[] author={"rehab:hep:workspace:view","rehab:hep:exercise:view","rehab:hep:prescription:create","rehab:hep:feedback:review","rehab:patient:app-invite"};
        for(int n=0;n<=author.length;n++){
            long id=100L+n;
            cn.iocoder.yudao.module.system.dal.dataobject.permission.MenuDO menu=new cn.iocoder.yudao.module.system.dal.dataobject.permission.MenuDO();
            menu.setId(id);menu.setStatus(0);menu.setParentId(n==0?0L:100L);menu.setPermission(n==0?"":author[n-1]);
            menus.put(id,menu);selected.add(id);
        }
        ReflectionTestUtils.setField(state,"menus",menus);
        ReflectionTestUtils.setField(state,"features",selected);
        ReflectionTestUtils.setField(state,"eligible",new java.util.TreeSet<>(selected));
        ReflectionTestUtils.setField(state,"packageUsers",1);
        Method readiness=OwnerPermissionManagementService.class.getDeclaredMethod("hepReadiness",type);readiness.setAccessible(true);
        Map<?,?> ready=(Map<?,?>)readiness.invoke(service,state);
        assertEquals(true,ready.get("serviceEnabled"));
        assertEquals(false,ready.get("therapistTemplateReady"));
        assertEquals(false,ready.get("clinicalSigningEnabled"));
        selected.remove(100L);
        Map<?,?> orphan=(Map<?,?>)readiness.invoke(service,state);
        assertEquals(false,orphan.get("serviceEnabled"));
        assertEquals(false,orphan.get("eligibleToEnable"));
        selected.add(100L);menus.get(100L).setStatus(1);
        Map<?,?> disabled=(Map<?,?>)readiness.invoke(service,state);
        assertEquals(false,disabled.get("serviceEnabled"));
        assertEquals(false,disabled.get("eligibleToEnable"));
        verifyNoInteractions(jdbc,packages,permissions);
    }

}
