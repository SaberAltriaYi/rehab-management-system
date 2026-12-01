package cn.iocoder.yudao.module.system.service.saas;
import cn.iocoder.yudao.module.system.service.oauth2.*;
import cn.iocoder.yudao.module.system.service.user.AdminUserService;
import cn.iocoder.yudao.module.system.dal.dataobject.oauth2.*;
import cn.iocoder.yudao.module.system.dal.dataobject.user.AdminUserDO;
import cn.iocoder.yudao.module.system.dal.mysql.oauth2.*;
import cn.iocoder.yudao.module.system.dal.redis.oauth2.OAuth2AccessTokenRedisDAO;
import cn.iocoder.yudao.framework.common.exception.ServiceException;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import java.time.LocalDateTime;
import java.util.List;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class SaasDisabledSessionTest {
    @Test void cachedAccessAndRefreshCannotReviveDisabledOrForeignIdentity() {
        OAuth2AccessTokenDO cached=new OAuth2AccessTokenDO().setUserId(73001L).setUserType(2).setExpiresTime(LocalDateTime.now().plusHours(1));cached.setTenantId(74001L);
        OAuth2TokenServiceImpl service=new OAuth2TokenServiceImpl(){@Override public OAuth2AccessTokenDO getAccessToken(String ignored){return cached;}};
        AdminUserService users=mock(AdminUserService.class);
        ReflectionTestUtils.setField(service,"deploymentMode","saas");ReflectionTestUtils.setField(service,"adminUserService",users);
        AdminUserDO disabled=new AdminUserDO().setId(73001L).setStatus(1);disabled.setTenantId(74001L);
        when(users.getUser(73001L)).thenReturn(disabled);
        assertThrows(ServiceException.class,()->service.checkAccessToken("synthetic-cached-token"));
        OAuth2RefreshTokenMapper refresh=mock(OAuth2RefreshTokenMapper.class);
        OAuth2RefreshTokenDO r=new OAuth2RefreshTokenDO().setUserId(73001L).setUserType(2).setClientId("synthetic");r.setTenantId(74001L);
        when(refresh.selectByRefreshToken("synthetic-refresh")).thenReturn(r);
        ReflectionTestUtils.setField(service,"oauth2RefreshTokenMapper",refresh);
        assertThrows(ServiceException.class,()->service.refreshAccessToken("synthetic-refresh","synthetic"));
        disabled.setStatus(0);disabled.setTenantId(74002L);
        assertThrows(ServiceException.class,()->service.checkAccessToken("synthetic-cached-token"));
        disabled.setTenantId(74001L);
        assertSame(cached,service.checkAccessToken("synthetic-cached-token"));
    }
    @Test void revocationRemovesOrphanRefreshTokensEvenWhenAccessListIsEmpty() {
        OAuth2TokenServiceImpl service=new OAuth2TokenServiceImpl();
        OAuth2AccessTokenMapper access=mock(OAuth2AccessTokenMapper.class);
        OAuth2RefreshTokenMapper refresh=mock(OAuth2RefreshTokenMapper.class);
        ReflectionTestUtils.setField(service,"oauth2AccessTokenMapper",access);ReflectionTestUtils.setField(service,"oauth2RefreshTokenMapper",refresh);
        when(access.selectListByUserIdAndUserType(73001L,2)).thenReturn(List.of());
        service.removeAccessToken(73001L,2);
        verify(refresh).deleteByUserIdAndUserType(73001L,2);
    }
}
