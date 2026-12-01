package cn.iocoder.yudao.module.system.service.saas;

import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import static org.junit.jupiter.api.Assertions.*;

class RuleAServiceReadbackTest {
    @Test void missingThenPrepareThenReadbackAndConflictAreIndependent() throws Exception {
        String applicationId=UUID.randomUUID().toString(),tenantUuid=UUID.randomUUID().toString();
        Map<String,Object> scope=Map.of("applicationId",applicationId,"tenantUuid",tenantUuid,"tenantId","12");
        Map<String,Object> req=Map.of("idempotencyKey",applicationId,"tenantUuid",tenantUuid);
        Map<String,Object> core=Map.of("tenant_id",12,"status","PREPARED");
        AtomicBoolean row=new AtomicBoolean(),conflict=new AtomicBoolean();
        AtomicInteger posts=new AtomicInteger();
        String secret="synthetic-token-not-a-live-credential-12345";
        HttpServer server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/internal/rule-a/",exchange->{
            try {
                if(!secret.equals(exchange.getRequestHeaders().getFirst("X-HEP-ONBOARDING-TOKEN"))) {exchange.sendResponseHeaders(401,-1);return;}
                if("POST".equals(exchange.getRequestMethod())){
                    posts.incrementAndGet();row.set(true);exchange.sendResponseHeaders(503,-1);return;
                }
                if(!row.get()){exchange.sendResponseHeaders(404,-1);return;}
                Map<String,Object> response=new HashMap<>(scope);response.put("state","PREPARED");
                if(conflict.get())response.put("tenantId","99");
                byte[] bytes=JsonUtils.toJsonString(response).getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200,bytes.length);exchange.getResponseBody().write(bytes);
            } finally {exchange.close();}
        });
        server.start();
        try {
            RuleAServiceReadback.Endpoint endpoint=new RuleAServiceReadback.Endpoint(server.getAddress().getPort(),"X-HEP-ONBOARDING-TOKEN",secret);
            RuleAServiceReadback.Endpoint unconfigured=new RuleAServiceReadback.Endpoint(1,"Authorization","");
            RuleAServiceReadback coord=new RuleAServiceReadback(unconfigured,endpoint);
            assertEquals("NOT_FOUND",((Map<?,?>)coord.reconcile(req,core,false).get("service_states")).get("hep"));
            assertEquals(0,posts.get());
            Map<String,Object> result=coord.reconcile(req,core,true);
            assertEquals("PREPARED",((Map<?,?>)result.get("service_states")).get("hep"));
            assertFalse(RuleAServiceReadback.allPrepared(result));
            assertEquals(1,posts.get());coord.reconcile(req,core,true);assertEquals(1,posts.get());
            conflict.set(true);
            assertEquals("SCOPE_CONFLICT",((Map<?,?>)coord.reconcile(req,core,true).get("service_states")).get("hep"));
            assertEquals(1,posts.get());
            assertTrue(RuleAServiceReadback.allPrepared(Map.of("service_states",Map.of("core","ACTIVE","motion","PREPARED","hep","PREPARED"))));
        } finally {server.stop(0);}
    }
}
