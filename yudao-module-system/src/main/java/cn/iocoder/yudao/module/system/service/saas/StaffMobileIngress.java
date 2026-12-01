package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.common.util.servlet.ServletUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Component;
import javax.servlet.http.HttpServletRequest;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.*;

/** Only an explicitly configured, private staff gateway can mark a request.
 * The desktop gateway MUST remove the header; direct Core ports MUST remain private.
 * This component never creates a listener, installs trust or probes arbitrary URLs. */
@Component
public class StaffMobileIngress {
    public static final String HEADER = "X-Rehab-Staff-Ingress";
    private static final ThreadLocal<HttpServletRequest> CURRENT = new ThreadLocal<>();
    private final String origin, keyFile, certFile;
    public StaffMobileIngress(@Value("${rehab.staff-mobile.origin:}") String origin,
                              @Value("${rehab.staff-mobile.gateway-key-file:}") String keyFile,
                              @Value("${rehab.staff-mobile.certificate-file:}") String certFile) {
        this.origin=origin; this.keyFile=keyFile; this.certFile=certFile;
    }
    static void bind(HttpServletRequest request) { CURRENT.set(request); }
    static void clear() { CURRENT.remove(); }
    static HttpServletRequest currentRequest() {
        HttpServletRequest req=CURRENT.get();
        return req!=null?req:ServletUtils.getRequest();
    }
    public boolean mobile() { return mobile(currentRequest()); }
    boolean mobile(HttpServletRequest request) {
        if (request==null || request.getHeader(HEADER)==null) return false;
        List<String> values=Collections.list(request.getHeaders(HEADER));
        String expected=key();
        if (values.size()!=1 || expected==null || !MessageDigest.isEqual(
                expected.getBytes(StandardCharsets.US_ASCII), values.get(0).getBytes(StandardCharsets.UTF_8))
                || network().entry()==null) throw new AccessDeniedException("员工手机入口未就绪");
        return true;
    }
    private String key() {
        try {
            Path p=Path.of(keyFile);
            if (!p.isAbsolute() || !Files.isRegularFile(p, LinkOption.NOFOLLOW_LINKS)
                    || Files.size(p)>80) return null;
            if(Files.getPosixFilePermissions(p).stream().anyMatch(v->v.name().startsWith("OTHERS_"))) return null;
            String v=Files.readString(p).strip();
            return v.matches("[0-9a-f]{64}") ? v : null;
        } catch(Exception e) { return null; }
    }
    public record Network(String state, String reason, String entry) {}
    public Network network() {
        if (origin==null || origin.isBlank()) return new Network("NOT_CONFIGURED","尚未配置机构可信 Wi-Fi 的 HTTPS 员工入口；当前电脑入口不能用于手机扫码。",null);
        try {
            URI uri=URI.create(origin);
            String host=uri.getHost();
            if (!"https".equals(uri.getScheme()) || host==null || uri.getUserInfo()!=null ||
                uri.getQuery()!=null || uri.getFragment()!=null || !(uri.getPath().isEmpty() || "/".equals(uri.getPath())) ||
                (uri.getPort()!=-1 && (uri.getPort()<1 || uri.getPort()>65535)) || !privateHost(host))
                return new Network("INVALID_ORIGIN","入口须为经批准的私有 HTTPS 地址，不接受本机回环或公网地址。",null);
            if (key()==null) return new Network("GATEWAY_UNCONFIGURED","受控员工网关尚未配置，不能发放入口。",null);
            Path cert=Path.of(certFile);
            if (!cert.isAbsolute() || !Files.isRegularFile(cert,LinkOption.NOFOLLOW_LINKS) || Files.size(cert)>1048576)
                return new Network("CERTIFICATE_UNVERIFIED","缺少入口证书，无法核对地址与证书是否匹配。",null);
            X509Certificate x;
            try(var in=Files.newInputStream(cert)){ x=(X509Certificate)CertificateFactory.getInstance("X.509").generateCertificate(in); }
            x.checkValidity();
            int type=host.matches("[0-9.]+")?7:2;
            Collection<List<?>> names=x.getSubjectAlternativeNames();
            if (names==null || names.stream().noneMatch(n->n.size()>1 && Objects.equals(n.get(0),type) && host.equalsIgnoreCase(String.valueOf(n.get(1)))))
                return new Network("CERTIFICATE_MISMATCH","入口地址与证书 SAN 不匹配。",null);
            return new Network("CONFIGURED_UNVERIFIED","服务端已核对配置与证书名称；网关可达性和手机证书信任仍须现场实测。","https://"+uri.getRawAuthority()+"/login");
        } catch(Exception e) { return new Network("CONFIGURATION_INVALID","入口或证书无效、过期或无法读取。",null); }
    }
    static boolean privateHost(String host) {
        if (host==null) return false;
        if (host.toLowerCase(Locale.ROOT).endsWith(".local") && host.length()>6) return true;
        String[] a=host.split("\\.",-1);
        if(a.length!=4) return false;
        try {
            int[] v=Arrays.stream(a).mapToInt(Integer::parseInt).toArray();
            for(int i=0;i<4;i++) if(v[i]<0 || v[i]>255 || !Integer.toString(v[i]).equals(a[i])) return false;
            return v[0]==10 || (v[0]==172 && v[1]>=16 && v[1]<=31) || (v[0]==192 && v[1]==168);
        } catch(NumberFormatException e) { return false; }
    }
}
