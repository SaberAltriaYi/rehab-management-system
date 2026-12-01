package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.system.controller.admin.user.vo.user.UserSaveReqVO;
import cn.iocoder.yudao.module.system.enums.permission.RoleCodeEnum;
import cn.iocoder.yudao.module.system.service.user.AdminUserService;
import cn.iocoder.yudao.module.system.service.permission.PermissionService;
import cn.iocoder.yudao.module.system.dal.dataobject.user.AdminUserDO;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.jdbc.support.KeyHolder;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;

@Service
public class SaasStaffInvitationService {
    private final JdbcTemplate jdbc;
    private final SaasTenantAdministrator administrator;
    private final SaasTenantAccessService access;
    private final AdminUserService users;
    private final PermissionService permissions;
    private static final SecureRandom RANDOM=new SecureRandom();
    public SaasStaffInvitationService(JdbcTemplate jdbc,SaasTenantAdministrator administrator,
            SaasTenantAccessService access,AdminUserService users,PermissionService permissions) {
        this.jdbc=jdbc;this.administrator=administrator;this.access=access;this.users=users;this.permissions=permissions;
    }
    @Transactional(rollbackFor=Exception.class)
    public Map<String,Object> issue(String email) {
        long actor=administrator.requireCurrent(); long tenant=tenant(); access.requireCurrentTenant();
        if(email==null || email.length()>50 || (email.chars().anyMatch(Character::isWhitespace) || !email.matches("[^@]+@[^@]+[.][^@]+")))
            throw new IllegalArgumentException("邀请邮箱格式不正确");
        Long therapistRoleId=findTherapistRoleId(tenant);
        byte[] random=new byte[32];RANDOM.nextBytes(random);
        String token=Base64.getUrlEncoder().withoutPadding().encodeToString(random);
        KeyHolder key=new GeneratedKeyHolder();
        jdbc.update(c->{java.sql.PreparedStatement s=c.prepareStatement("INSERT INTO saas_staff_invitations(tenant_id,role_id,recipient_email,token_hash,invited_by,expires_at) VALUES (?,?,?,?,?,TIMESTAMPADD(HOUR,72,CURRENT_TIMESTAMP))",new String[]{"id"});
            s.setLong(1,tenant);s.setLong(2,therapistRoleId);s.setString(3,email.trim().toLowerCase(Locale.ROOT));
            s.setString(4,digest(tenant,token));s.setLong(5,actor);return s;},key);
        Map<String,Object> result=new LinkedHashMap<>(); result.put("id",Objects.requireNonNull(key.getKey()).longValue());
        result.put("tenantId",tenant);result.put("token",token);result.put("expiresInHours",72);
        return result; // The authenticated administrator must deliver this once via a trusted channel.
    }
    public List<Map<String,Object>> list(long afterId) {
        administrator.requireCurrent();access.requireCurrentTenant();
        return jdbc.queryForList("SELECT id,recipient_email,CASE WHEN status='pending' AND expires_at<=CURRENT_TIMESTAMP THEN 'expired' ELSE status END AS status,expires_at,accepted_user_id,created_at FROM saas_staff_invitations WHERE tenant_id=? AND id>? ORDER BY id LIMIT 100",tenant(),afterId);
    }
    @Transactional(rollbackFor=Exception.class)
    public void revoke(long id) {
        administrator.requireCurrent();access.requireCurrentTenant();
        if(jdbc.update("UPDATE saas_staff_invitations SET status='revoked' WHERE tenant_id=? AND id=? AND status='pending'",tenant(),id)!=1)
            throw new AccessDeniedException("邀请不存在或已经处理");
    }
    @Transactional(rollbackFor=Exception.class)
    public Long accept(String token,String username,String password,String nickname) {
        if(!TransactionSynchronizationManager.isActualTransactionActive()) throw new IllegalStateException("Invitation redemption requires a transaction");
        long tenant=tenant();String hash=digest(tenant,token);
        // Subscription mutex serializes invitation redemption seat reservations in this tenant.
        if(jdbc.queryForList("SELECT tenant_id FROM tenant_subscriptions WHERE tenant_id=? FOR UPDATE",Long.class,tenant).size()!=1)
            throw invalid();
        Map<String,Object> plan=access.requireCurrentTenant();
        List<Map<String,Object>> rows=jdbc.queryForList("SELECT id,role_id,recipient_email,status,accepted_user_id FROM saas_staff_invitations WHERE tenant_id=? AND token_hash=? AND status IN ('pending','accepted') FOR UPDATE",tenant,hash);
        if(rows.size()!=1) throw invalid();Map<String,Object> invitation=rows.get(0);
        if ("accepted".equals(invitation.get("status"))) {
            Object existingId = invitation.get("accepted_user_id");
            if (!(existingId instanceof Number)) throw invalid();
            // A lost-response retry is idempotent only for the same account.
            // The bearer link alone must not disclose another employee's ID.
            Integer sameAccount = jdbc.queryForObject(
                "SELECT COUNT(*) FROM system_users WHERE tenant_id=? AND id=? AND username=? AND email=? AND deleted=0",
                Integer.class,tenant,((Number)existingId).longValue(),username,invitation.get("recipient_email"));
            if (!Integer.valueOf(1).equals(sameAccount)) throw invalid();
            return ((Number) existingId).longValue(); // lost-response retry is idempotent
        }
        Integer liveInvitation = jdbc.queryForObject("SELECT COUNT(*) FROM saas_staff_invitations WHERE id=? AND tenant_id=? AND expires_at>CURRENT_TIMESTAMP",
                Integer.class,invitation.get("id"),tenant);
        if (!Integer.valueOf(1).equals(liveInvitation)) throw invalid();
        long role=((Number)invitation.get("role_id")).longValue();
        Integer validRole=jdbc.queryForObject("SELECT COUNT(*) FROM system_role WHERE tenant_id=? AND id=? AND code=? AND status=0 AND deleted=0",
                Integer.class,tenant,role,RoleCodeEnum.TENANT_REHAB_THERAPIST.getCode());
        if(!Integer.valueOf(1).equals(validRole)) throw invalid();
        Long count=jdbc.queryForObject("SELECT COUNT(*) FROM system_users WHERE tenant_id=? AND deleted=0",Long.class,tenant);
        Object limit=plan.get("max_users");
        if(count==null || !(limit instanceof Number) || count>=((Number)limit).longValue())
            throw new AccessDeniedException("机构账号配额不足");
        UserSaveReqVO req=new UserSaveReqVO();req.setUsername(username);req.setPassword(password);
        req.setNickname(nickname);req.setEmail((String)invitation.get("recipient_email"));
        Long user=users.createUser(req);
        permissions.assignUserRole(user,Collections.singleton(role));
        if(jdbc.update("UPDATE saas_staff_invitations SET status='accepted',accepted_user_id=?,accepted_at=CURRENT_TIMESTAMP WHERE tenant_id=? AND id=? AND status='pending'",user,tenant,invitation.get("id"))!=1) throw invalid();
        if(jdbc.update("UPDATE tenant_usage SET user_count=(SELECT COUNT(*) FROM system_users WHERE tenant_id=? AND deleted=0) WHERE tenant_id=?",tenant,tenant)!=1) throw new IllegalStateException("Tenant usage ledger missing");
        return user;
    }
    /** Reuse the member's authenticated, same-tenant employee account; never claim an account by email alone. */
    @Transactional(rollbackFor=Exception.class)
    public Long acceptExisting(String token, Long authenticatedUserId) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) throw new IllegalStateException("Invitation redemption requires a transaction");
        long tenant=tenant();
        if(authenticatedUserId==null||authenticatedUserId<=0) throw invalid();
        AdminUserDO user=users.getUser(authenticatedUserId);
        if(user==null||!tenantEquals(user.getTenantId(),tenant)||!Integer.valueOf(0).equals(user.getStatus())) throw invalid();
        if(jdbc.queryForList("SELECT tenant_id FROM tenant_subscriptions WHERE tenant_id=? FOR UPDATE",Long.class,tenant).size()!=1) throw invalid();
        access.requireCurrentTenant();
        List<Map<String,Object>> rows=jdbc.queryForList("SELECT id,role_id,recipient_email,status,accepted_user_id FROM saas_staff_invitations WHERE tenant_id=? AND token_hash=? AND status IN ('pending','accepted') FOR UPDATE",
                tenant,digest(tenant,token));
        if(rows.size()!=1) throw invalid();
        Map<String,Object> invitation=rows.get(0);
        if("accepted".equals(invitation.get("status"))) {
            if(authenticatedUserId.equals(((Number)invitation.get("accepted_user_id")).longValue())) return authenticatedUserId;
            throw invalid();
        }
        Integer live = jdbc.queryForObject("SELECT COUNT(*) FROM saas_staff_invitations WHERE tenant_id=? AND id=? AND expires_at>CURRENT_TIMESTAMP",
                Integer.class,tenant,invitation.get("id"));
        if(!Integer.valueOf(1).equals(live)||
            user.getEmail()==null || !user.getEmail().equalsIgnoreCase((String)invitation.get("recipient_email"))) throw invalid();
        long role=((Number)invitation.get("role_id")).longValue();
        Integer validRole=jdbc.queryForObject("SELECT COUNT(*) FROM system_role WHERE tenant_id=? AND id=? AND code=? AND status=0 AND deleted=0",
                Integer.class,tenant,role,RoleCodeEnum.TENANT_REHAB_THERAPIST.getCode());
        if(!Integer.valueOf(1).equals(validRole)) throw invalid();
        Set<Long> existingRoles=new HashSet<>(permissions.getUserRoleIdListByUserId(authenticatedUserId));
        existingRoles.add(role);
        permissions.assignUserRole(authenticatedUserId,existingRoles);
        if(jdbc.update("UPDATE saas_staff_invitations SET status='accepted',accepted_user_id=?,accepted_at=CURRENT_TIMESTAMP WHERE tenant_id=? AND id=? AND status='pending'",
                authenticatedUserId,tenant,invitation.get("id"))!=1) throw invalid();
        // An existing employee already consumes one seat; do not increase tenant usage.
        return authenticatedUserId;
    }
    private static boolean tenantEquals(Long actual,long expected) { return actual!=null&&actual==expected; }
    private long tenant() {
        Long tenant=TenantContextHolder.getTenantId();
        if(tenant==null || tenant<=0 || TenantContextHolder.isIgnore()) throw invalid();return tenant;
    }
    private Long findTherapistRoleId(long tenant) {
        // New invitations must use the least-privilege template. Never fall
        // back to the legacy rehab_therapist role, which may carry broad grants.
        List<Long> roles=jdbc.queryForList("SELECT id FROM system_role WHERE tenant_id=? AND code=? AND status=0 AND deleted=0",
                Long.class,tenant,RoleCodeEnum.TENANT_REHAB_THERAPIST.getCode());
        if(roles.size()!=1) throw new IllegalStateException("请先为本机构配置唯一启用的康复治疗师角色模板");
        return roles.get(0);
    }
    static String digest(long tenant,String token) {
        if(tenant<=0 || token==null || !token.matches("[A-Za-z0-9_-]{43}")) throw invalid();
        try {
            byte[] bytes=MessageDigest.getInstance("SHA-256").digest(("rehab:staff:v1:"+tenant+":"+token).getBytes(StandardCharsets.US_ASCII));
            StringBuilder result=new StringBuilder();for(byte b:bytes) result.append(String.format("%02x",b&255));return result.toString();
        } catch(NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }
    private static AccessDeniedException invalid() {return new AccessDeniedException("邀请无效、已使用或已过期");}
}
