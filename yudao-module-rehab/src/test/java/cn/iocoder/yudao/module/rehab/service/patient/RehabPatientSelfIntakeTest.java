package cn.iocoder.yudao.module.rehab.service.patient;

import cn.hutool.crypto.digest.DigestUtil;
import cn.iocoder.yudao.framework.common.exception.ServiceException;
import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import cn.iocoder.yudao.framework.security.core.LoginUser;
import cn.iocoder.yudao.framework.tenant.core.context.TenantContextHolder;
import cn.iocoder.yudao.module.rehab.controller.admin.patient.vo.RehabPatientCreateReqVO;
import cn.iocoder.yudao.module.rehab.controller.admin.patient.vo.RehabPatientCreateRespVO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.assignment.RehabTherapistAssignmentDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.log.RehabPatientOperationLogDO;
import cn.iocoder.yudao.module.rehab.dal.dataobject.patient.RehabPatientDO;
import cn.iocoder.yudao.module.rehab.dal.mysql.assignment.RehabTherapistAssignmentMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.log.RehabPatientOperationLogMapper;
import cn.iocoder.yudao.module.rehab.dal.mysql.patient.RehabPatientMapper;
import cn.iocoder.yudao.module.rehab.service.RehabDataPermissionService;
import cn.iocoder.yudao.module.rehab.service.episode.RehabEpisodeService;
import cn.iocoder.yudao.module.system.api.permission.PermissionApi;
import cn.iocoder.yudao.module.system.api.user.AdminUserApi;
import cn.iocoder.yudao.module.system.api.user.dto.AdminUserRespDTO;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.*;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class RehabPatientSelfIntakeTest {
    private final RehabPatientServiceImpl service = new RehabPatientServiceImpl();
    private final RehabPatientMapper patients = mock(RehabPatientMapper.class);
    private final RehabTherapistAssignmentMapper assignments = mock(RehabTherapistAssignmentMapper.class);
    private final RehabPatientOperationLogMapper logs = mock(RehabPatientOperationLogMapper.class);
    private final RehabEpisodeService episodes = mock(RehabEpisodeService.class);
    private final RehabDataPermissionService visibility = mock(RehabDataPermissionService.class);
    private final PermissionApi permissions = mock(PermissionApi.class);
    private final AdminUserApi users = mock(AdminUserApi.class);
    private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
    private final RehabPatientCreateReqVO request = new RehabPatientCreateReqVO();

    @BeforeEach void setup() {
        ReflectionTestUtils.setField(service,"patientMapper",patients);
        ReflectionTestUtils.setField(service,"assignmentMapper",assignments);
        ReflectionTestUtils.setField(service,"operationLogMapper",logs);
        ReflectionTestUtils.setField(service,"episodeService",episodes);
        ReflectionTestUtils.setField(service,"dataPermissionService",visibility);
        ReflectionTestUtils.setField(service,"permissionApi",permissions);
        ReflectionTestUtils.setField(service,"adminUserApi",users);
        ReflectionTestUtils.setField(service,"jdbcTemplate",jdbc);
        TenantContextHolder.setTenantId(1L);
        LoginUser login = new LoginUser();
        login.setId(7L); login.setUserType(2); login.setTenantId(1L);
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(login,null,Collections.emptyList()));
        request.setName("SYNTHETIC"); request.setInitEpisode(true); request.setSelfResponsible(true);
        request.setCreateRequestId(UUID.randomUUID().toString());
    }
    @AfterEach void clear() {
        SecurityContextHolder.clearContext(); TenantContextHolder.clear();
    }
    private void eligible() {
        when(visibility.isTherapist(7L)).thenReturn(true);
        when(permissions.hasAnyPermissions(7L,"rehab:patient:create")).thenReturn(true);
        AdminUserRespDTO user = new AdminUserRespDTO(); user.setId(7L); user.setStatus(0);
        when(users.getUser(7L)).thenReturn(user);
    }
    private void reserve(String response) {
        Map<String,Object> row = new HashMap<>();
        row.put("request_fingerprint",DigestUtil.sha256Hex(JsonUtils.toJsonString(request)));
        row.put("response_json",response);
        when(jdbc.queryForMap(startsWith("SELECT request_fingerprint"),eq(1L),eq(7L),anyString())).thenReturn(row);
    }
    @Test void rejectsNoTherapistRoleWithoutWrites() {
        assertThrows(ServiceException.class,()->service.createPatient(request,7L));
        verifyNoInteractions(patients,assignments,episodes,jdbc);
    }
    @Test void rejectsMissingCreatePermissionWithoutWrites() {
        when(visibility.isTherapist(7L)).thenReturn(true);
        assertThrows(ServiceException.class,()->service.createPatient(request,7L));
        verifyNoInteractions(patients,assignments,episodes,jdbc);
    }
    @Test void rejectsDifferentTenantWithoutWrites() {
        TenantContextHolder.setTenantId(2L);
        assertThrows(ServiceException.class,()->service.createPatient(request,7L));
        verifyNoInteractions(patients,assignments,episodes,jdbc);
    }
    @Test void rejectsClientAssigneeEvenForEligibleTherapist() {
        eligible(); request.setCurrentTherapistUserId(8L);
        assertThrows(ServiceException.class,()->service.createPatient(request,7L));
        verifyNoInteractions(patients,assignments,episodes,jdbc);
    }
    @Test void rejectsMissingInitialEpisode() {
        eligible(); request.setInitEpisode(false);
        assertThrows(ServiceException.class,()->service.createPatient(request,7L));
        verifyNoInteractions(patients,assignments,episodes,jdbc);
    }
    @Test void createsPatientEpisodeAndAuditForAuthenticatedOperatorOnly() {
        eligible(); reserve(null);
        when(patients.selectListByNameAndPhone(anyString(),isNull())).thenReturn(Collections.emptyList());
        when(patients.insert(any(RehabPatientDO.class))).thenAnswer(i->{RehabPatientDO p=i.getArgument(0);p.setId(42L);return 1;});
        when(episodes.createInitialEpisodeIfNeeded(eq(42L),eq(7L),eq(true),isNull(),isNull(),eq(7L))).thenReturn(43L);
        when(jdbc.update(startsWith("UPDATE rehab_patient_create_request"),anyString(),eq(1L),eq(7L),anyString())).thenReturn(1);
        RehabPatientCreateRespVO r=service.createPatient(request,7L);
        assertEquals(42L,r.getId());
        verify(patients).insert(org.mockito.ArgumentMatchers.<RehabPatientDO>argThat(p->Objects.equals(p.getCurrentTherapistUserId(),7L)));
        verify(assignments).insert(org.mockito.ArgumentMatchers.<RehabTherapistAssignmentDO>argThat(a->Objects.equals(a.getPatientId(),42L)&&Objects.equals(a.getTherapistUserId(),7L)&&Objects.equals(a.getAssignedBy(),7L)&&"primary".equals(a.getRoleType())&&"active".equals(a.getAssignStatus())));
        verify(logs,times(2)).insert(any(RehabPatientOperationLogDO.class));
    }
    @Test void exactReplayReturnsReceiptWithoutCreatingAgain() {
        eligible();
        RehabPatientCreateRespVO r=new RehabPatientCreateRespVO(); r.setId(42L);r.setPatientNo("PT42");
        reserve(JsonUtils.toJsonString(r));
        assertEquals(42L,service.createPatient(request,7L).getId());
        verifyNoInteractions(patients,assignments,episodes,logs);
    }
}
