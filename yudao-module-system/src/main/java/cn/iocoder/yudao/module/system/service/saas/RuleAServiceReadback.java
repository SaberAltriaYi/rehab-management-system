package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Internal, independently persisted service registration. PREPARED means the
 * registry was read back; it does not imply clinical workflow verification. */
@Component
public final class RuleAServiceReadback {
    private final Endpoint motion, hep;
    @org.springframework.beans.factory.annotation.Autowired
    public RuleAServiceReadback(@Value("${REHAB_CORE_BRIDGE_TOKEN:}") String motionToken,
                                 @Value("${HEP_ONBOARDING_TOKEN:}") String hepToken) {
        this(new Endpoint(8806,"Authorization",motionToken==null?"":"Bearer "+motionToken),
             new Endpoint(8088,"X-HEP-ONBOARDING-TOKEN",hepToken));
    }
    RuleAServiceReadback(Endpoint motion,Endpoint hep) {this.motion=motion;this.hep=hep;}

    public Map<String,Object> reconcile(Map<String,Object> request,Map<String,Object> core,boolean write) {
        if(!Arrays.asList("PREPARED","ACTIVE").contains(core.get("status"))) return core;
        Object id=core.get("tenant_id");
        if(!(id instanceof Number)||((Number)id).longValue()<=0) throw new IllegalStateException("CORE_SCOPE_INVALID");
        Map<String,Object> scope=new LinkedHashMap<>();
        scope.put("applicationId",request.get("idempotencyKey"));
        scope.put("tenantUuid",request.get("tenantUuid"));
        scope.put("tenantId",Long.toString(((Number)id).longValue()));
        Map<String,String> states=new LinkedHashMap<>();
        states.put("core",String.valueOf(core.get("status")));
        states.put("motion",motion.reconcile(scope,write));
        states.put("hep",hep.reconcile(scope,write));
        Map<String,Object> result=new LinkedHashMap<>(core);
        result.put("service_states",states);
        result.put("all_services_prepared",allPrepared(result));
        return result;
    }
    public static boolean allPrepared(Map<String,Object> receipt) {
        Object s=receipt.get("service_states");
        if(!(s instanceof Map))return false;
        Map<?,?> states=(Map<?,?>)s;
        return Arrays.asList("PREPARED","ACTIVE").contains(states.get("core")) &&
            "PREPARED".equals(states.get("motion")) && "PREPARED".equals(states.get("hep"));
    }
    static final class Endpoint {
        final int port;
        final String header,token;
        Endpoint(int port,String header,String token){this.port=port;this.header=header;this.token=token==null?"":token;}
        String reconcile(Map<String,Object> scope,boolean write) {
            if(token.length()<("Authorization".equals(header)?39:32))return "NOT_CONFIGURED";
            try {
                Result before=call(scope,false);
                if(before.code==200)return matches(scope,before.body)?"PREPARED":"SCOPE_CONFLICT";
                if(before.code==409)return "SCOPE_CONFLICT";
                if(before.code!=404)return "READBACK_FAILED";
                if(!write)return "NOT_FOUND";
                // POST may succeed before transport failure. Only readback can establish success.
                try {call(scope,true);}catch(IOException|RuntimeException ignored){}
                Result after=call(scope,false);
                if(after.code==200)return matches(scope,after.body)?"PREPARED":"SCOPE_CONFLICT";
                if(after.code==409)return "SCOPE_CONFLICT";
                return "PREPARE_FAILED";
            }catch(IOException|RuntimeException ignored){return "READBACK_FAILED";}
        }
        private boolean matches(Map<String,Object> scope,Map<String,Object> body) {
            return body!=null && "PREPARED".equals(body.get("state")) &&
                Objects.equals(scope.get("applicationId"),body.get("applicationId")) &&
                Objects.equals(scope.get("tenantUuid"),body.get("tenantUuid")) &&
                Objects.equals(scope.get("tenantId"),String.valueOf(body.get("tenantId")));
        }
        private Result call(Map<String,Object> scope,boolean write) throws IOException {
            String path=write?"/internal/rule-a/prepare":"/internal/rule-a/readback?applicationId="+
                scope.get("applicationId")+"&tenantUuid="+scope.get("tenantUuid")+"&tenantId="+scope.get("tenantId");
            HttpURLConnection conn=(HttpURLConnection)new URL("http://127.0.0.1:"+port+path).openConnection(Proxy.NO_PROXY);
            conn.setConnectTimeout(2000);conn.setReadTimeout(2500);conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod(write?"POST":"GET");conn.setRequestProperty(header,token);
            conn.setRequestProperty("Accept","application/json");
            try {
                if(write){byte[] bytes=JsonUtils.toJsonString(scope).getBytes(StandardCharsets.UTF_8);
                    conn.setDoOutput(true);conn.setRequestProperty("Content-Type","application/json");
                    conn.setFixedLengthStreamingMode(bytes.length);try(OutputStream out=conn.getOutputStream()){out.write(bytes);}}
                int code=conn.getResponseCode();
                if(code!=200)return new Result(code,null);
                try(InputStream in=conn.getInputStream();ByteArrayOutputStream out=new ByteArrayOutputStream()){
                    byte[] buf=new byte[1024];int n;while((n=in.read(buf))!=-1){if(out.size()+n>8192)throw new IOException("bounded receipt");out.write(buf,0,n);}
                    return new Result(code,JsonUtils.parseObject(new String(out.toByteArray(),StandardCharsets.UTF_8),Map.class));
                }
            }finally{conn.disconnect();}
        }
    }
    static final class Result {
        final int code;final Map<String,Object> body;
        Result(int code,Map<String,Object> body){this.code=code;this.body=body;}
    }
}
