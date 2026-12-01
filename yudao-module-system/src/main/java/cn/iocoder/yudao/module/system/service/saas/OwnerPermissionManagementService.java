package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.util.TenantUtils;
import cn.iocoder.yudao.module.system.controller.admin.tenant.vo.packages.TenantPackageSaveReqVO;
import cn.iocoder.yudao.module.system.dal.dataobject.permission.MenuDO;
import cn.iocoder.yudao.module.system.service.permission.PermissionService;
import cn.iocoder.yudao.module.system.service.permission.RoleService;
import cn.iocoder.yudao.module.system.controller.admin.permission.vo.role.RoleSaveReqVO;
import cn.iocoder.yudao.module.system.enums.permission.RoleTypeEnum;
import cn.iocoder.yudao.module.system.service.tenant.TenantPackageService;
import cn.iocoder.yudao.module.system.service.tenant.TenantRolePermissionTemplate;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mzt.logapi.starter.annotation.LogRecord;
import com.baomidou.dynamic.datasource.annotation.DSTransactional;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import java.util.stream.Collectors;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Owner's machine-authenticated, scoped rights workspace.
 *
 * The subscription package is a feature CEILING, never a role assignment.
 * Platform/clinical powers cannot be granted through this workspace. Raw JDBC
 * is used for a read-only, cross-tenant inventory: every query is explicitly
 * scoped. Writes reuse TenantPackageService / PermissionService to trigger the
 * application's standard authorization-cache invalidation.
 *
 * Reads only explicitly scoped platform ceiling approvals. The existing operate-log is the
 * serialized, audit-backed source of idempotency and recovery deltas.
 */
@Service
@ConditionalOnProperty(name = "yudao.owner-permissions.enabled", havingValue = "true")
@RequiredArgsConstructor
public class OwnerPermissionManagementService {

    private static final String ADMIN = "tenant_admin";
    private static final String THERAPIST = "tenant_rehab_therapist";
    private static final String REVIEWER = "tenant_rehab_clinical_reviewer";
    private static final String HEP_ROLE = "tenant_rehab_hep_author";
    private static final long PREVIEW_HEP_ROLE = -1L;
    private static final String LOG_TYPE = "OWNER_PERMISSION_MANAGEMENT";
    private static final long PREVIEW_TTL_SECONDS = 120;
    private static final int MAX_MEMBERS = 200;
    private static final int MAX_MENUS = 1000;
    private static final String AUDIT_PREFIX = "opm-";
    private static final Set<String> PROTECTED = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList(
                    "rehab:report:approve", "rehab:report:lock", "rehab:report:review",
                    "rehab:motion:review", "rehab:motion:sign", "rehab:motion:audit",
                    "rehab:patient:data-governance", "rehab:hep:exercise:review",
                    "rehab:hep:prescription:issue", "rehab:hep:integration:admin"
            )));
    private static final Set<String> HEP_AUTHOR = new LinkedHashSet<>(Arrays.asList(
            "rehab:hep:workspace:view", "rehab:hep:exercise:view",
            "rehab:hep:prescription:create", "rehab:hep:feedback:review",
            "rehab:patient:app-invite"));
    private static final Set<String> HEP_REVIEWER = new LinkedHashSet<>(Arrays.asList(
            "rehab:hep:workspace:view", "rehab:hep:exercise:view",
            "rehab:hep:prescription:issue"));

    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final TenantPackageService packages;
    private final PermissionService permissionService;
    private final RoleService roleService;

    @Value("${yudao.owner-permissions.token:}")
    private String machineSecret;

    public static final class Fault extends RuntimeException {
        private final String code;
        public Fault(String code) { super(code); this.code = code; }
        public String getCode() { return code; }
    }
    private static Fault fault(String code) { return new Fault(code); }

    private static final class State {
        long tenantId;
        String tenantUuid;
        String organization;
        long packageId;
        long planId;
        String packageName;
        int packageStatus;
        int packageUsers;
        Set<Long> features = new TreeSet<>();
        Set<Long> eligible = new TreeSet<>();
        Map<Long, MenuDO> menus = new TreeMap<>();
        Map<Long, String> roleCode = new TreeMap<>();
        Map<Long, String> roleName = new TreeMap<>();
        Map<Long, Integer> roleType = new TreeMap<>();
        Map<Long, Integer> roleScope = new TreeMap<>();
        Map<Long, Set<Long>> roleMenus = new TreeMap<>();
        Map<Long, String> members = new TreeMap<>();
        Map<Long, String> nicknames = new TreeMap<>();
        Map<Long, Set<Long>> userRoles = new TreeMap<>();
        String version;
        boolean ruleA;
    }

    private static long id(Object value) { return ((Number) value).longValue(); }
    private static int num(Object value) { return ((Number) value).intValue(); }
    private static String str(Object value) { return String.valueOf(value); }
    private static boolean bitZero(Map<String,Object> row) {
        Object value = row.get("deleted");
        return value instanceof byte[] ? ((byte[]) value)[0] == 0 : Boolean.FALSE.equals(value);
    }
    private static void check(boolean condition, String code) {
        if (!condition) throw fault(code);
    }
    private static Set<Long> ids(Object incoming, String code, int maximum) {
        check(incoming instanceof List, code);
        List<?> raw = (List<?>) incoming;
        check(raw.size() <= maximum, code);
        Set<Long> ids = new TreeSet<>();
        for (Object item : raw) {
            check(item instanceof Number && id(item) > 0 && ids.add(id(item)), code);
        }
        return ids;
    }
    private static String sha(String data) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(data.getBytes(StandardCharsets.UTF_8));
            StringBuilder result = new StringBuilder();
            for (byte b : digest) result.append(String.format("%02x", b & 255));
            return result.toString();
        } catch (Exception e) { throw new IllegalStateException(e); }
    }
    private String json(Object object) {
        try { return mapper.writeValueAsString(object); }
        catch (Exception e) { throw new IllegalStateException(e); }
    }
    private Map<String,Object> object(String data) {
        try { return mapper.readValue(data, new TypeReference<Map<String,Object>>(){}); }
        catch (Exception e) { throw fault("INVALID_PREVIEW_TOKEN"); }
    }
    private Set<Long> jsonIds(String data) {
        try { return ids(mapper.readValue(data, List.class), "INVALID_PACKAGE_MENU", MAX_MENUS); }
        catch (Fault error) { throw error; }
        catch (Exception error) { throw fault("INVALID_PACKAGE_MENU"); }
    }
    private String sign(String message) {
        check(machineSecret != null && machineSecret.length() >= 24, "PERMISSION_MACHINE_DISABLED");
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(machineSecret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(
                    mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) { throw new IllegalStateException(e); }
    }
    private String issue(Map<String,Object> command) {
        String encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(
                json(command).getBytes(StandardCharsets.UTF_8));
        return encoded + "." + sign(encoded);
    }
    private Map<String,Object> verify(String token) {
        check(token != null && token.length() < 12000 && token.matches("[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"),
                "INVALID_PREVIEW_TOKEN");
        String[] parts = token.split("\\.", 2);
        String expected = sign(parts[0]);
        check(MessageDigest.isEqual(expected.getBytes(StandardCharsets.US_ASCII),
                parts[1].getBytes(StandardCharsets.US_ASCII)), "INVALID_PREVIEW_TOKEN");
        check(parts[0].length() < 10000, "INVALID_PREVIEW_TOKEN");
        return object(new String(Base64.getUrlDecoder().decode(parts[0]), StandardCharsets.UTF_8));
    }
    private static Map<String,Object> map(Object... keysAndValues) {
        Map<String,Object> result = new LinkedHashMap<>();
        for (int i=0; i<keysAndValues.length; i+=2) result.put((String)keysAndValues[i], keysAndValues[i+1]);
        return result;
    }

    private State load(long tenantId, String tenantUuid) {
        check(tenantId > 0 && tenantUuid != null &&
                tenantUuid.matches("[0-9a-f-]{36}"), "INVALID_TENANT_SCOPE");
        List<Map<String,Object>> tenants = jdbc.queryForList(
                "SELECT id,name,tenant_uuid,package_id,status FROM system_tenant " +
                "WHERE id=? AND tenant_uuid=? AND deleted=b'0'", tenantId, tenantUuid);
        check(tenants.size() == 1 && num(tenants.get(0).get("status")) == 0, "TENANT_SCOPE_MISMATCH");
        State state = new State();
        state.tenantId = tenantId;
        state.tenantUuid = tenantUuid;
        state.organization = str(tenants.get(0).get("name"));
        state.packageId = id(tenants.get(0).get("package_id"));
        List<Map<String,Object>> subscriptions = jdbc.queryForList(
                "SELECT plan_id,status FROM tenant_subscriptions WHERE tenant_id=? AND status='active'",
                tenantId);
        check(subscriptions.size() == 1, "TENANT_SUBSCRIPTION_INACTIVE");
        state.planId = id(subscriptions.get(0).get("plan_id"));
        List<Map<String,Object>> pkgs = jdbc.queryForList(
                "SELECT name,menu_ids,status FROM system_tenant_package WHERE id=? AND deleted=b'0'",
                state.packageId);
        check(pkgs.size() == 1 && num(pkgs.get(0).get("status")) == 0, "TENANT_PACKAGE_INACTIVE");
        state.packageName = str(pkgs.get(0).get("name"));
        state.packageStatus = num(pkgs.get(0).get("status"));
        state.features = jsonIds(str(pkgs.get(0).get("menu_ids")));
        state.packageUsers = jdbc.queryForObject(
                "SELECT COUNT(*) FROM system_tenant WHERE package_id=? AND deleted=b'0'", Integer.class,
                state.packageId);
        check(state.packageUsers >= 1, "TENANT_PACKAGE_INACTIVE");
        for (Map<String,Object> row : jdbc.queryForList(
                "SELECT id,parent_id,name,permission,type,status,deleted FROM system_menu")) {
            if (!bitZero(row)) continue;
            MenuDO menu = new MenuDO();
            menu.setId(id(row.get("id")));
            menu.setParentId(id(row.get("parent_id")));
            menu.setName(str(row.get("name")));
            menu.setPermission(str(row.get("permission")));
            menu.setType(num(row.get("type")));
            menu.setStatus(num(row.get("status")));
            state.menus.put(menu.getId(),menu);
        }
        check(!state.features.isEmpty() && state.features.size() <= MAX_MENUS
                && state.menus.keySet().containsAll(state.features), "INVALID_PACKAGE_MENU");
        // Never treat a disabled shared catalogue as tenant approval.
        state.eligible.addAll(approvedCeiling(state.tenantId,state.tenantUuid,state.packageId,
                state.planId,state.features));
        List<String> ruleRefs=jdbc.queryForList("SELECT approval_ref FROM rehab_owner_permission_ceiling WHERE tenant_id=? AND tenant_uuid=? AND package_id=? AND plan_id=? AND active=1 AND approved_at<=CURRENT_TIMESTAMP",
            String.class,state.tenantId,state.tenantUuid,state.packageId,state.planId);
        state.ruleA=ruleRefs.size()==1&&ruleRefs.get(0).matches("RULE_A_V1:[0-9a-f-]{36}");
        state.eligible.removeIf(i -> !state.menus.containsKey(i) ||
                state.menus.get(i).getStatus() != 0);
        for (Map<String,Object> row : jdbc.queryForList(
                "SELECT id,code,name,type,data_scope FROM system_role " +
                "WHERE tenant_id=? AND deleted=b'0' AND status=0", tenantId)) {
            long role = id(row.get("id"));
            state.roleCode.put(role, str(row.get("code")));
            state.roleName.put(role, str(row.get("name")));
            state.roleType.put(role, num(row.get("type")));
            state.roleScope.put(role, num(row.get("data_scope")));
            state.roleMenus.put(role, new TreeSet<>());
        }
        check(state.roleCode.values().contains(ADMIN) &&
                state.roleCode.values().contains(THERAPIST), "TENANT_ROLE_TEMPLATE_MISSING");
        for (Map<String,Object> row : jdbc.queryForList(
                "SELECT role_id,menu_id FROM system_role_menu WHERE tenant_id=? AND deleted=b'0'",
                tenantId)) {
            long role = id(row.get("role_id"));
            if (state.roleMenus.containsKey(role)) state.roleMenus.get(role).add(id(row.get("menu_id")));
        }
        for (Map<String,Object> row : jdbc.queryForList(
                "SELECT id,username,nickname FROM system_users WHERE tenant_id=? AND deleted=b'0' AND status=0 " +
                "ORDER BY id LIMIT ?", tenantId, MAX_MEMBERS+1)) {
            long uid = id(row.get("id"));
            state.members.put(uid,str(row.get("username")));
            state.nicknames.put(uid,str(row.get("nickname")));
            state.userRoles.put(uid,new TreeSet<>());
        }
        check(state.members.size() <= MAX_MEMBERS, "TOO_MANY_TENANT_USERS");
        for (Map<String,Object> row : jdbc.queryForList(
                "SELECT user_id,role_id FROM system_user_role WHERE tenant_id=? AND deleted=b'0'", tenantId)) {
            long uid = id(row.get("user_id")), role = id(row.get("role_id"));
            if (state.userRoles.containsKey(uid) && state.roleCode.containsKey(role)) {
                state.userRoles.get(uid).add(role);
            }
        }
        // Optimistic revision is derived from Core's actual entitlement,
        // templates, users and authorization mappings (not an Owner copy).
        state.version = sha(json(Arrays.asList(state.tenantId, state.tenantUuid,
                state.packageId, state.planId, state.features, state.eligible,
                state.roleCode, state.roleType, state.roleScope, state.roleMenus,
                state.members, state.userRoles)));
        return state;
    }

    Set<Long> approvedCeiling(long tenantId,String tenantUuid,long packageId,long planId,
                             Set<Long> existingFeatures) {
        Set<Long> result=new TreeSet<>(existingFeatures);
        List<Map<String,Object>> approvals=jdbc.queryForList(
                "SELECT menu_ids FROM rehab_owner_permission_ceiling WHERE tenant_id=? AND tenant_uuid=? "+
                "AND package_id=? AND plan_id=? AND active=1 AND approval_ref<>'' AND approved_at<=CURRENT_TIMESTAMP",
                tenantId,tenantUuid,packageId,planId);
        check(approvals.size()<=1,"AMBIGUOUS_APPROVED_CEILING");
        if(approvals.size()==1)result.addAll(jsonIds(str(approvals.get(0).get("menu_ids"))));
        check(result.size()<=MAX_MENUS,"INVALID_PACKAGE_MENU");
        return result;
    }

    private static boolean protectedMenu(MenuDO menu) {
        String p = menu.getPermission();
        return p == null || !p.startsWith("rehab:") || PROTECTED.contains(p) ||
                p.startsWith("rehab:hep:integration:") || p.contains(":governance");
    }
    private static String module(MenuDO menu) {
        String p = menu.getPermission();
        if (p == null || !p.startsWith("rehab:")) return "系统目录";
        String[] parts = p.split(":");
        return parts.length >= 2 ? parts[1] : "rehab";
    }
    private List<MenuDO> enabledMenus(State s) {
        return s.menus.values().stream().filter(m -> m.getStatus() == 0)
                .collect(Collectors.toList());
    }
    private Map<Long,Set<Long>> targetMenus(State s, Set<Long> desired) {
        Map<Long,Set<Long>> next = new TreeMap<>();
        for (Map.Entry<Long,String> role : s.roleCode.entrySet()) {
            String code = role.getValue();
            Set<Long> granted = TenantRolePermissionTemplate.isTemplateRole(code)
                    ? (s.ruleA?TenantRolePermissionTemplate.resolveRuleAMenuIds(code,desired,enabledMenus(s)):TenantRolePermissionTemplate.resolveMenuIds(code, desired, enabledMenus(s)))
                    : s.roleMenus.getOrDefault(role.getKey(), Collections.emptySet()).stream()
                        .filter(desired::contains).collect(Collectors.toCollection(TreeSet::new));
            next.put(role.getKey(), new TreeSet<>(granted));
        }
        return next;
    }
    private static Set<Long> effectiveMenus(Set<Long> roles, Map<Long,Set<Long>> roleMenus, Set<Long> features) {
        Set<Long> result = new TreeSet<>();
        for (Long role : roles) result.addAll(roleMenus.getOrDefault(role, Collections.emptySet()));
        result.retainAll(features);
        return result;
    }
    // Read-only module readiness; inspecting installed menu definitions never
    // expands the approved ceiling or changes the staff role assignments.
    static Map<String,Object> hepReadiness(Set<String> installed, Set<String> packagePermissions,
            Set<String> eligible, Map<Long,Set<String>> authorPermissions,
            Map<Long,Set<String>> reviewerPermissions, int packageUsers) {
        Set<String> required = new LinkedHashSet<>(HEP_AUTHOR);
        Set<String> missingInstalled = new LinkedHashSet<>(required);
        missingInstalled.removeAll(installed);
        Set<String> missingPackage = new LinkedHashSet<>(required);
        missingPackage.removeAll(packagePermissions);
        Set<String> outsideCeiling = new LinkedHashSet<>(missingPackage);
        outsideCeiling.removeAll(eligible);
        Set<String> missingClinicalPackage = new LinkedHashSet<>(HEP_REVIEWER);
        missingClinicalPackage.removeAll(packagePermissions);
        Set<Long> authors = authorPermissions.entrySet().stream()
                .filter(e -> e.getValue().containsAll(HEP_AUTHOR)).map(Map.Entry::getKey)
                .collect(Collectors.toSet());
        Set<Long> reviewers = reviewerPermissions.entrySet().stream()
                .filter(e -> e.getValue().containsAll(HEP_REVIEWER)).map(Map.Entry::getKey)
                .collect(Collectors.toSet());
        boolean independent = authors.stream().anyMatch(a -> reviewers.stream().anyMatch(b -> !a.equals(b)));
        String status = !missingInstalled.isEmpty() ? "CORE_MODULE_MISSING"
                : !missingPackage.isEmpty() ? (packageUsers > 1 ? "SHARED_PACKAGE" : "PACKAGE_REQUIRED")
                : authors.isEmpty() ? "THERAPIST_REQUIRED"
                : !independent ? "INDEPENDENT_REVIEWER_REQUIRED" : "READY_FOR_ASSIGNMENT";
        return map("status",status,"missingInstalled",missingInstalled,"missingPackage",missingPackage,
                "outsideApprovedCeiling",outsideCeiling,"missingClinicalPackage",missingClinicalPackage,"authorCount",authors.size(),
                "reviewerCount",reviewers.size(),"independentPair",independent);
    }
    private Set<String> activePermissions(State s, Collection<Long> ids) {
        return ids.stream().map(s.menus::get).filter(Objects::nonNull)
                .filter(m -> m.getStatus()==0).map(MenuDO::getPermission)
                .filter(Objects::nonNull).collect(Collectors.toSet());
    }
    private Map<String,Object> hepReadiness(State s) {
        Map<Long,Set<String>> authors = new TreeMap<>();
        Map<Long,Set<String>> reviewers = new TreeMap<>();
        for (Long uid : s.members.keySet()) {
            Set<Long> rids = s.userRoles.get(uid);
            Set<String> codes = rids.stream().map(s.roleCode::get).collect(Collectors.toSet());
            Set<String> effective = activePermissions(s,effectiveMenus(rids,s.roleMenus,s.features));
            if (codes.contains(THERAPIST) && codes.contains(HEP_ROLE)) authors.put(uid,effective);
            if (codes.contains(REVIEWER)) reviewers.put(uid,effective);
        }
        Map<String,Object> result = hepReadiness(activePermissions(s,s.menus.keySet()),
                activePermissions(s,s.features),activePermissions(s,s.eligible),authors,reviewers,s.packageUsers);
        // Service entitlement and clinical signature are independent. The
        // ordinary Owner preview/commit rules remain the only write path.
        // This is a read-only proposal within the *existing* approved ceiling.
        Set<String> installed = activePermissions(s,s.menus.keySet());
        Set<String> present = activePermissions(s,s.features);
        boolean serviceEnabled = reachablePermissions(s,s.features).containsAll(HEP_AUTHOR);
        Set<Long> proposed = new TreeSet<>(s.features);
        String blocker = null;
        if (!installed.containsAll(HEP_AUTHOR)) blocker = "CORE_MODULE_MISSING";
        else if (!serviceEnabled && s.packageUsers != 1) blocker = "SHARED_PACKAGE";
        else if (!serviceEnabled) {
            for (String permission : HEP_AUTHOR) {
                if (present.contains(permission)) continue;
                List<MenuDO> candidates = enabledMenus(s).stream()
                        .filter(m -> permission.equals(m.getPermission()))
                        .filter(m -> s.eligible.contains(m.getId()) && !protectedMenu(m))
                        .collect(Collectors.toList());
                if (candidates.size()!=1) { blocker="APPROVED_CEILING_REQUIRED"; break; }
                MenuDO menu = candidates.get(0);
                Set<Long> visited = new HashSet<>();
                while (menu != null && !proposed.contains(menu.getId())) {
                    if (!visited.add(menu.getId()) || !s.eligible.contains(menu.getId())
                            || protectedMenu(menu)) { blocker="PROTECTED_OR_OUTSIDE_CEILING"; break; }
                    proposed.add(menu.getId());
                    long parent=menu.getParentId();
                    if(parent==0)break;
                    menu=s.menus.get(parent);
                    if(menu==null){blocker="INVALID_MENU_TREE";break;}
                }
                if(blocker!=null)break;
            }
            if(blocker==null){
                try { validateFeatures(s,proposed); }
                catch(Fault f){ blocker=f.getCode(); }
                if(blocker==null && !reachablePermissions(s,proposed).containsAll(HEP_AUTHOR))
                    blocker="INVALID_MENU_TREE";
            }
        }
        result.put("serviceEnabled",serviceEnabled);
        result.put("eligibleToEnable",!serviceEnabled && blocker==null);
        result.put("enableBlocker",blocker==null?"":blocker);
        result.put("enableMenuIds",!serviceEnabled && blocker==null?proposed:Collections.emptyList());
        Set<Long> therapistMenus=TenantRolePermissionTemplate.resolveMenuIds(THERAPIST,
                serviceEnabled?s.features:proposed,enabledMenus(s));
        result.put("therapistTemplateReady",reachablePermissions(s,therapistMenus).containsAll(HEP_AUTHOR));
        Set<Long> hepRoleMenus=TenantRolePermissionTemplate.resolveMenuIds(HEP_ROLE,
                serviceEnabled?s.features:proposed,enabledMenus(s));
        result.put("hepRoleTemplateReady",reachablePermissions(s,hepRoleMenus).containsAll(HEP_AUTHOR));
        result.put("clinicalSigningEnabled",reachablePermissions(s,s.features).containsAll(HEP_REVIEWER));
        return result;
    }
    // An existing orphan or disabled ancestor is not a usable service route.
    // Read-only check; does not repair menus, change a role or expand a ceiling.
    private Set<String> reachablePermissions(State s, Set<Long> ids) {
        Set<Long> reachable=new HashSet<>();
        for(Long id:ids){
            Long current=id;
            Set<Long> seen=new HashSet<>();
            while(current!=null && current!=0L && seen.add(current) && ids.contains(current)){
                MenuDO m=s.menus.get(current);
                if(m==null||m.getStatus()!=0)break;
                current=m.getParentId();
            }
            if(Long.valueOf(0L).equals(current))reachable.add(id);
        }
        return activePermissions(s,reachable);
    }
    private static long therapistId(State s) {
        return s.roleCode.entrySet().stream().filter(r -> THERAPIST.equals(r.getValue()))
                .map(Map.Entry::getKey).findFirst().orElseThrow(() -> fault("TENANT_ROLE_TEMPLATE_MISSING"));
    }
    private static long hepRoleId(State s) {
        List<Long> roles=s.roleCode.entrySet().stream().filter(e -> HEP_ROLE.equals(e.getValue()))
                .map(Map.Entry::getKey).collect(Collectors.toList());
        check(roles.size()<=1,"HEP_ROLE_TEMPLATE_INCONSISTENT");
        if(roles.isEmpty())return PREVIEW_HEP_ROLE;
        long role=roles.get(0);
        check(Objects.equals(s.roleType.get(role),RoleTypeEnum.SYSTEM.getType())
                && Objects.equals(s.roleScope.get(role),TenantRolePermissionTemplate.definition(HEP_ROLE).getDataScope()),
                "HEP_ROLE_TEMPLATE_INCONSISTENT");
        return role;
    }
    private Map<Long,Boolean> hepStaffChanges(State s,Object raw) {
        if(raw==null)return Collections.emptyMap();
        check(raw instanceof List&&((List<?>)raw).size()<=MAX_MEMBERS,"INVALID_HEP_STAFF_CHANGES");
        Map<Long,Boolean> result=new TreeMap<>();
        for(Object item:(List<?>)raw){
            check(item instanceof Map,"INVALID_HEP_STAFF_CHANGES");
            Map<?,?> row=(Map<?,?>)item;
            check(row.size()==2&&row.get("userId") instanceof Number&&row.get("enabled") instanceof Boolean,"INVALID_HEP_STAFF_CHANGES");
            long uid=id(row.get("userId"));
            check(s.members.containsKey(uid)&&result.putIfAbsent(uid,(Boolean)row.get("enabled"))==null,"FOREIGN_OR_DISABLED_STAFF");
        }
        return result;
    }
    private void validateHepStaff(State s,Set<Long> desired,Map<Long,Boolean> therapists,Map<Long,Boolean> hep){
        long therapist=therapistId(s),hepRole=hepRoleId(s);
        boolean service=reachablePermissions(s,desired).containsAll(HEP_AUTHOR);
        Set<Long> allowed=TenantRolePermissionTemplate.resolveMenuIds(HEP_ROLE,desired,enabledMenus(s));
        for(Map.Entry<Long,Set<Long>> entry:s.userRoles.entrySet()){
            long uid=entry.getKey();
            boolean therapistBefore=entry.getValue().contains(therapist);
            boolean therapistAfter=therapists.getOrDefault(uid,therapistBefore);
            boolean hepBefore=entry.getValue().contains(hepRole);
            boolean hepAfter=hep.getOrDefault(uid,hepBefore);
            if(hepAfter){
                check(therapistAfter&&(hepBefore||therapistBefore),"HEP_THERAPIST_REQUIRED");
                check(service&&reachablePermissions(s,allowed).containsAll(HEP_AUTHOR),"HEP_SERVICE_NOT_ENABLED");
                if(hepRole!=PREVIEW_HEP_ROLE && desired.equals(s.features))
                    check(s.roleMenus.getOrDefault(hepRole,Collections.emptySet()).equals(allowed),
                            "HEP_ROLE_TEMPLATE_INCONSISTENT");
            }
        }
    }
    private long ensureHepRole(State s){
        long existing=hepRoleId(s);
        if(existing!=PREVIEW_HEP_ROLE)return existing;
        final long[] result={PREVIEW_HEP_ROLE};
        TenantUtils.execute(s.tenantId,()->{
            TenantRolePermissionTemplate.Definition definition=TenantRolePermissionTemplate.definition(HEP_ROLE);
            RoleSaveReqVO req=new RoleSaveReqVO();
            req.setName(definition.getName()).setCode(definition.getCode()).setSort(definition.getSort())
                    .setRemark("Owner 家庭训练独立岗位模板");
            long role=roleService.createRole(req,RoleTypeEnum.SYSTEM.getType());
            roleService.updateTenantTemplateRoleDataScope(role,definition.getDataScope());
            permissionService.assignRoleMenu(role,TenantRolePermissionTemplate.resolveMenuIds(HEP_ROLE,s.features,enabledMenus(s)));
            result[0]=role;
        });
        check(result[0]>0,"HEP_ROLE_TEMPLATE_INCONSISTENT");
        return result[0];
    }
    private static void checkStaffInput(State state, Map<Long,Boolean> changes) {
        long therapist = therapistId(state);
        for (Map.Entry<Long,Boolean> item : changes.entrySet()) {
            check(state.members.containsKey(item.getKey()), "FOREIGN_OR_DISABLED_STAFF");
            Set<Long> roles = state.userRoles.get(item.getKey());
            check(roles != null && roles.stream().allMatch(state.roleCode::containsKey),
                    "STAFF_ROLE_INCONSISTENT");
            // Only the therapist entitlement can be assigned/removed here.
            // Existing admin & credential-gated reviewer roles are preserved.
            check(state.roleType.get(therapist) == 1, "TENANT_ROLE_TEMPLATE_MISSING");
        }
    }
    private Map<Long,Boolean> staffChanges(State s, Object raw) {
        check(raw instanceof List && ((List<?>)raw).size() <= MAX_MEMBERS, "INVALID_STAFF_CHANGES");
        Map<Long,Boolean> changes = new TreeMap<>();
        for (Object item : (List<?>) raw) {
            check(item instanceof Map, "INVALID_STAFF_CHANGES");
            Map<?,?> row = (Map<?,?>) item;
            check(row.size()==2 && row.get("userId") instanceof Number &&
                    row.get("therapist") instanceof Boolean, "INVALID_STAFF_CHANGES");
            long uid = id(row.get("userId"));
            check(uid>0 && changes.putIfAbsent(uid,(Boolean) row.get("therapist")) == null,
                    "INVALID_STAFF_CHANGES");
        }
        checkStaffInput(s, changes);
        return changes;
    }
    private static Map<Long,Set<Long>> proposedRoles(State s, Map<Long,Boolean> changes) {
        long therapist = therapistId(s);
        Map<Long,Set<Long>> result = new TreeMap<>();
        for (Map.Entry<Long,Set<Long>> entry : s.userRoles.entrySet()) {
            Set<Long> ids = new TreeSet<>(entry.getValue());
            Boolean enabled = changes.get(entry.getKey());
            if (enabled != null) {
                if (enabled) ids.add(therapist);
                else ids.remove(therapist);
            }
            result.put(entry.getKey(),ids);
        }
        return result;
    }
    private void validateFeatures(State state, Set<Long> next) {
        check(!next.isEmpty() && next.size() <= MAX_MENUS
                && state.eligible.containsAll(next), "FEATURE_OUTSIDE_APPROVED_CEILING");
        for (Long i : state.eligible) {
            MenuDO item = state.menus.get(i);
            if (protectedMenu(item)) {
                check(state.features.contains(i) == next.contains(i), "PROTECTED_FEATURE_IMMUTABLE");
            }
        }
        for (Long i : next) {
            MenuDO item = state.menus.get(i);
            check(item != null && item.getStatus()==0, "INVALID_MENU_TREE");
            long parent = item.getParentId();
            // Existing D2's 274-menu legacy catalogue may contain an orphan
            // whose ancestor was not included at initial provisioning. Preserve
            // that unchanged baseline, but never introduce a NEW orphan or
            // detach an ancestor that was previously selected.
            if (parent!=0 && (!state.features.contains(i) || state.features.contains(parent))) {
                check(next.contains(parent), "INVALID_MENU_TREE");
            }
        }
        check(state.packageUsers==1, "SHARED_PACKAGE_NEEDS_SPLIT");
    }
    private Map<String,Object> impact(State current, Set<Long> desired, Map<Long,Boolean> changes, Map<Long,Boolean> hepChanges) {
        Map<Long,Set<Long>> oldMenus = current.roleMenus;
        Map<Long,Set<Long>> newMenus = targetMenus(current, desired);
        Map<Long,Set<Long>> newRoles = proposedRoles(current, changes);
        long hepRole=hepRoleId(current);
        if(!hepChanges.isEmpty()){
            newMenus.put(hepRole,TenantRolePermissionTemplate.resolveMenuIds(HEP_ROLE,desired,enabledMenus(current)));
            for(Map.Entry<Long,Boolean> item:hepChanges.entrySet()){
                if(item.getValue())newRoles.get(item.getKey()).add(hepRole);
                else newRoles.get(item.getKey()).remove(hepRole);
            }
        }
        List<Map<String,Object>> users = new ArrayList<>();
        for (Long uid : current.members.keySet()) {
            Set<Long> before = effectiveMenus(current.userRoles.get(uid), oldMenus, current.features);
            Set<Long> after = effectiveMenus(newRoles.get(uid), newMenus, desired);
            Set<Long> gained = new TreeSet<>(after); gained.removeAll(before);
            Set<Long> lost = new TreeSet<>(before); lost.removeAll(after);
            if (!gained.isEmpty() || !lost.isEmpty() || changes.containsKey(uid) || hepChanges.containsKey(uid)) {
                users.add(map("userId",uid,"username",current.members.get(uid),
                        "addedMenuIds",gained,"removedMenuIds",lost,
                        "continuedCount",after.size()-gained.size()));
            }
        }
        Set<Long> added = new TreeSet<>(desired); added.removeAll(current.features);
        Set<Long> removed = new TreeSet<>(current.features); removed.removeAll(desired);
        return map("addedMenuIds",added,"removedMenuIds",removed,
                "affectedUsers",users,"affectedUsersCount",users.size(),
                "sharedPackageTenants",current.packageUsers,
                "requiresRelogin","仅菜单路由已在会话加载时固定时，需要刷新或重新登录",
                "roleTemplatesFixed",true);
    }
    public Map<String,Object> snapshot(long tenantId, String tenantUuid) {
        State s = load(tenantId, tenantUuid);
        List<Map<String,Object>> catalog = new ArrayList<>();
        for (Long mid : s.eligible) {
            MenuDO menu = s.menus.get(mid);
            catalog.add(map("id",mid,"name",menu.getName(),"parentId",menu.getParentId(),
                    "type",menu.getType(),"permission",menu.getPermission(),
                    "module",module(menu),"selected",s.features.contains(mid),
                    "protected",protectedMenu(menu),
                    "reason",protectedMenu(menu)?"平台/临床签发与权限治理受保护":"机构可配置的既有业务功能"));
        }
        List<Map<String,Object>> roles = new ArrayList<>();
        for (Long rid : s.roleCode.keySet()) {
            String code = s.roleCode.get(rid);
            roles.add(map("id",rid,"code",code,"name",s.roleName.get(rid),
                    "dataScope",s.roleScope.get(rid),
                    "templateFixed",TenantRolePermissionTemplate.isTemplateRole(code),
                    "assignable",THERAPIST.equals(code),
                    "menuIds",s.roleMenus.get(rid),
                    "actualCount",s.roleMenus.get(rid).size()));
        }
        List<Map<String,Object>> members = new ArrayList<>();
        for (Long uid : s.members.keySet()) {
            Set<Long> rids = s.userRoles.get(uid);
            Set<Long> effective = effectiveMenus(rids,s.roleMenus,s.features);
            List<String> roleCodes = rids.stream().map(s.roleCode::get).filter(Objects::nonNull)
                    .collect(Collectors.toList());
            members.add(map("userId",uid,"username",s.members.get(uid),
                    "nickname",s.nicknames.get(uid),"roleCodes",roleCodes,
                    "therapist",roleCodes.contains(THERAPIST),
                    "hepGranted",roleCodes.contains(HEP_ROLE),
                    "effectiveMenuIds",effective,
                    "effectivePermissions",effective.stream().map(s.menus::get)
                            .filter(Objects::nonNull).map(MenuDO::getPermission)
                            .filter(p -> p!=null && !p.isEmpty()).distinct().sorted()
                            .collect(Collectors.toList())));
        }
        Long usedSeats=jdbc.queryForObject(
                "SELECT COUNT(*) FROM system_users WHERE tenant_id=? AND deleted=b'0'",Long.class,s.tenantId);
        return map("tenantId",s.tenantId,"tenantUuid",s.tenantUuid,
                "organization",s.organization,"planId",s.planId,"packageId",s.packageId,
                "packageName",s.packageName,"packageUsedByTenants",s.packageUsers,
                "features",s.features,"catalog",catalog,"roles",roles,"members",members,
                "hepReadiness",hepReadiness(s),"seatUsage",map("used",usedSeats),
                "version",s.version,"source","CORE_DB_036");
    }

    public Map<String,Object> preview(long tenantId, String uuid, String actor,
            Map<String,Object> input) {
        State s = load(tenantId, uuid);
        check(actor != null && actor.matches("[a-zA-Z0-9._-]{4,40}"), "INVALID_OWNER_ACTOR");
        Set<String> required=new HashSet<>(Arrays.asList("version","menuIds","staffChanges","requestId"));
        Set<String> allowed=new HashSet<>(required);allowed.add("hepStaffChanges");
        check(input.keySet().containsAll(required)&&allowed.containsAll(input.keySet()),
                "INVALID_PREVIEW_REQUEST");
        check(Objects.equals(s.version,input.get("version")), "PERMISSION_VERSION_CONFLICT");
        String requestId = str(input.get("requestId"));
        check(requestId.matches("[0-9a-f-]{36}"), "INVALID_OPERATION_ID");
        Set<Long> desired = ids(input.get("menuIds"),"INVALID_MENU_SELECTION",MAX_MENUS);
        Map<Long,Boolean> changes = staffChanges(s,input.get("staffChanges"));
        Map<Long,Boolean> hepChanges=hepStaffChanges(s,input.get("hepStaffChanges"));
        validateFeatures(s,desired);
        validateHepStaff(s,desired,changes,hepChanges);
        Map<String,Object> effect = impact(s,desired,changes,hepChanges);
        check(!desired.equals(s.features) || !changes.isEmpty() || !hepChanges.isEmpty(), "NO_PERMISSION_CHANGE");
        Map<String,Object> command = map("tenantId",tenantId,"tenantUuid",uuid,
                "actor",actor,"version",s.version,"requestId",requestId,
                "menuIds",desired,"staffChanges",input.get("staffChanges"),
                "issuedAt",Instant.now().getEpochSecond());
        if(input.containsKey("hepStaffChanges"))command.put("hepStaffChanges",input.get("hepStaffChanges"));
        return map("previewToken",issue(command),"version",s.version,
                "expiresInSeconds",PREVIEW_TTL_SECONDS,"impact",effect);
    }

    private Map<String,Object> auditEntry(long tenantId, String op) {
        List<Map<String,Object>> found=jdbc.queryForList(
                "SELECT trace_id,extra,create_time,action FROM system_operate_log " +
                "WHERE tenant_id=? AND type=? AND trace_id=? AND deleted=b'0' LIMIT 2",
                tenantId,LOG_TYPE,op);
        check(found.size()<=1,"DUPLICATE_PERMISSION_AUDIT");
        return found.isEmpty()?null:found.get(0);
    }
    @DSTransactional
    public Map<String,Object> commit(long tenantId,String uuid,String actor,String previewToken) {
        Map<String,Object> command=verify(previewToken);
        check(Objects.equals(command.get("tenantUuid"),uuid) &&
                command.get("tenantId") instanceof Number &&
                id(command.get("tenantId"))==tenantId &&
                Objects.equals(command.get("actor"),actor), "PREVIEW_SCOPE_MISMATCH");
        String requestId=str(command.get("requestId"));
        check(requestId.matches("[0-9a-f-]{36}"), "INVALID_OPERATION_ID");
        String trace=AUDIT_PREFIX+requestId;
        // Lock the tenant first, so concurrent writes through this managed
        // contract serialize. Owner and other paths must use their own gates.
        List<Map<String,Object>> lock=jdbc.queryForList(
                "SELECT id FROM system_tenant WHERE id=? AND tenant_uuid=? AND deleted=b'0' FOR UPDATE",
                tenantId,uuid);
        check(lock.size()==1,"TENANT_SCOPE_MISMATCH");
        Map<String,Object> existing=auditEntry(tenantId,trace);
        if (existing != null) {
            Map<String,Object> data=object(str(existing.get("extra")));
            check(Objects.equals(data.get("commandDigest"),sha(json(command))),"OPERATION_REPLAY_CONFLICT");
            return map("status","ALREADY_APPLIED","version",data.get("afterVersion"),
                    "operationId",requestId,"reloadRequired",true);
        }
        long issued=id(command.get("issuedAt"));
        long now=Instant.now().getEpochSecond();
        check(issued<=now+5 && now-issued<=PREVIEW_TTL_SECONDS,"PREVIEW_EXPIRED");
        State s=load(tenantId,uuid);
        check(Objects.equals(s.version,command.get("version")),"PERMISSION_VERSION_CONFLICT");
        Set<Long> desired=ids(command.get("menuIds"),"INVALID_MENU_SELECTION",MAX_MENUS);
        Map<Long,Boolean> changes=staffChanges(s,command.get("staffChanges"));
        Map<Long,Boolean> hepChanges=hepStaffChanges(s,command.get("hepStaffChanges"));
        validateFeatures(s,desired);
        validateHepStaff(s,desired,changes,hepChanges);
        Set<Long> added=new TreeSet<>(desired); added.removeAll(s.features);
        Set<Long> removed=new TreeSet<>(s.features); removed.removeAll(desired);
        List<Map<String,Object>> staffDeltas=new ArrayList<>();
        List<Map<String,Object>> hepStaffDeltas=new ArrayList<>();
        long therapist=therapistId(s);
        for (Map.Entry<Long,Boolean> item:changes.entrySet()) {
            boolean before=s.userRoles.get(item.getKey()).contains(therapist);
            if (before!=item.getValue()) staffDeltas.add(
                    map("userId",item.getKey(),"before",before,"after",item.getValue()));
        }
        long oldHepRole=hepRoleId(s);
        for(Map.Entry<Long,Boolean> item:hepChanges.entrySet()){
            boolean before=s.userRoles.get(item.getKey()).contains(oldHepRole);
            if(before!=item.getValue())hepStaffDeltas.add(map("userId",item.getKey(),"before",before,"after",item.getValue()));
        }
        check(!added.isEmpty() || !removed.isEmpty() || !staffDeltas.isEmpty() || !hepStaffDeltas.isEmpty(),"NO_PERMISSION_CHANGE");
        if (!added.isEmpty() || !removed.isEmpty()) {
            TenantPackageSaveReqVO req=new TenantPackageSaveReqVO();
            req.setId(s.packageId);
            req.setName(s.packageName);
            req.setStatus(s.packageStatus);
            req.setRemark("Owner 权限管理：保持开户绑定、固定岗位最小权限");
            req.setMenuIds(desired);
            packages.updateTenantPackage(req);
        }
        State afterPackage=load(tenantId,uuid);
        final long actualHepRole=hepStaffDeltas.isEmpty()?hepRoleId(afterPackage):ensureHepRole(afterPackage);
        Set<Long> affectedStaff=new TreeSet<>();
        staffDeltas.forEach(d -> affectedStaff.add(id(d.get("userId"))));
        hepStaffDeltas.forEach(d -> affectedStaff.add(id(d.get("userId"))));
        for(long uid:affectedStaff){
            TenantUtils.execute(tenantId,()->{
                Set<Long> next=new TreeSet<>(permissionService.getUserRoleIdListByUserId(uid));
                if(changes.containsKey(uid)){
                    if(changes.get(uid))next.add(therapist);else next.remove(therapist);
                }
                if(hepChanges.containsKey(uid)){
                    if(hepChanges.get(uid))next.add(actualHepRole);else next.remove(actualHepRole);
                }
                permissionService.assignUserRole(uid,next);
            });
        }
        State after=load(tenantId,uuid);
        check(after.features.equals(desired),"POSTCHECK_PACKAGE_MISMATCH");
        for (Map.Entry<Long,Set<Long>> entry:targetMenus(s,desired).entrySet()) {
            check(after.roleMenus.getOrDefault(entry.getKey(),Collections.emptySet())
                    .equals(entry.getValue()),"POSTCHECK_TEMPLATE_MISMATCH");
        }
        for (Map<String,Object> item:staffDeltas) {
            long uid=id(item.get("userId"));
            check(after.userRoles.get(uid).contains(therapist)==(Boolean)item.get("after"),
                    "POSTCHECK_STAFF_MISMATCH");
        }
        Map<String,Object> audit=map("actor",actor,"commandDigest",sha(json(command)),
                "beforeVersion",s.version,"afterVersion",after.version,
                "added",added,"removed",removed,"staffDeltas",staffDeltas,
                "hepStaffDeltas",hepStaffDeltas,
                "affectedUsers",impact(s,desired,changes,hepChanges).get("affectedUsersCount"));
        if(!hepStaffDeltas.isEmpty()){
            check(after.roleMenus.getOrDefault(actualHepRole,Collections.emptySet()).equals(
                    TenantRolePermissionTemplate.resolveMenuIds(HEP_ROLE,desired,enabledMenus(after))),"POSTCHECK_HEP_TEMPLATE_MISMATCH");
            for(Map<String,Object> item:hepStaffDeltas){
                long uid=id(item.get("userId"));
                check(after.userRoles.get(uid).contains(actualHepRole)==(Boolean)item.get("after"),"POSTCHECK_HEP_STAFF_MISMATCH");
            }
        }
        String details=json(audit);
        check(details.length()<=1900,"AUDIT_PAYLOAD_TOO_LARGE");
        int inserted=jdbc.update("INSERT INTO system_operate_log" +
                "(trace_id,user_id,user_type,type,sub_type,biz_id,action,success,extra,creator,updater,tenant_id,deleted)" +
                " VALUES (?,0,0,?,'PERMISSION_SAVED',?,'Owner MFA confirmed tenant permission change',b'1',?,?,?, ?,b'0')",
                trace,LOG_TYPE,tenantId,details,actor,actor,tenantId);
        check(inserted==1,"PERMISSION_AUDIT_FAILED");
        return map("status","APPLIED","operationId",requestId,"version",after.version,
                "reloadRequired",true,"actual",snapshot(tenantId,uuid));
    }

    public Map<String,Object> history(long tenantId,String uuid) {
        State s=load(tenantId,uuid);
        List<Map<String,Object>> entries=new ArrayList<>();
        for (Map<String,Object> row:jdbc.queryForList(
                "SELECT trace_id,extra,create_time,success FROM system_operate_log " +
                "WHERE tenant_id=? AND type=? AND deleted=b'0' ORDER BY id DESC LIMIT 50",
                tenantId,LOG_TYPE)) {
            Map<String,Object> extra=object(str(row.get("extra")));
            entries.add(map("operationId",str(row.get("trace_id")).substring(AUDIT_PREFIX.length()),
                    "actor",extra.get("actor"),"at",str(row.get("create_time")),
                    "added",extra.get("added"),"removed",extra.get("removed"),
                    "staffDeltas",extra.get("staffDeltas"),
                    "hepStaffDeltas",extra.getOrDefault("hepStaffDeltas",Collections.emptyList()),
                    "beforeVersion",extra.get("beforeVersion"),
                    "afterVersion",extra.get("afterVersion"),
                    "canRestore",Objects.equals(s.version,extra.get("afterVersion"))));
        }
        return map("version",s.version,"events",entries);
    }
    public Map<String,Object> restorePreview(long tenantId,String uuid,String actor,
            String operationId,String requestId) {
        State s=load(tenantId,uuid);
        check(operationId!=null && operationId.matches("[0-9a-f-]{36}"),"INVALID_OPERATION_ID");
        check(requestId!=null && requestId.matches("[0-9a-f-]{36}"),"INVALID_OPERATION_ID");
        Map<String,Object> entry=auditEntry(tenantId,AUDIT_PREFIX+operationId);
        check(entry!=null,"AUDIT_EVENT_NOT_FOUND");
        Map<String,Object> data=object(str(entry.get("extra")));
        check(Objects.equals(s.version,data.get("afterVersion")),"RESTORE_HAS_DEPENDENT_CHANGES");
        Set<Long> desired=new TreeSet<>(s.features);
        desired.removeAll(ids(data.get("added"),"INVALID_AUDIT_RESTORE",MAX_MENUS));
        desired.addAll(ids(data.get("removed"),"INVALID_AUDIT_RESTORE",MAX_MENUS));
        List<Map<String,Object>> changes=new ArrayList<>();
        Object deltas=data.get("staffDeltas");
        check(deltas instanceof List,"INVALID_AUDIT_RESTORE");
        for (Object item:(List<?>)deltas) {
            check(item instanceof Map,"INVALID_AUDIT_RESTORE");
            Map<?,?> delta=(Map<?,?>)item;
            changes.add(map("userId",delta.get("userId"),"therapist",delta.get("before")));
        }
        Map<String,Object> request=map("version",s.version,"menuIds",new ArrayList<>(desired),
                "staffChanges",changes,"requestId",requestId);
        List<Map<String,Object>> hepChanges=new ArrayList<>();
        Object hepDeltas=data.getOrDefault("hepStaffDeltas",Collections.emptyList());
        check(hepDeltas instanceof List,"INVALID_AUDIT_RESTORE");
        for(Object item:(List<?>)hepDeltas){
            check(item instanceof Map,"INVALID_AUDIT_RESTORE");
            Map<?,?> delta=(Map<?,?>)item;
            hepChanges.add(map("userId",delta.get("userId"),"enabled",delta.get("before")));
        }
        if(!hepChanges.isEmpty())request.put("hepStaffChanges",hepChanges);
        Map<String,Object> preview=preview(tenantId,uuid,actor,request);
        preview.put("restoreOf",operationId);
        return preview;
    }
}
