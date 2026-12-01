package cn.iocoder.yudao.module.rehab.service.assessment;

import cn.iocoder.yudao.framework.common.exception.ServiceException;
import cn.iocoder.yudao.framework.common.util.json.JsonUtils;
import java.time.LocalDate;
import java.util.*;

/** Validates provenance and missing-value states; never classifies or prescribes. */
final class RehabScoliosisRecord {
    static void validate(Object input) {
        Map<?,?> data;
        try {
            data=input instanceof Map?(Map<?,?>)input:JsonUtils.parseObject(String.valueOf(input),Map.class);
        }catch(Exception ex){throw invalid();}
        if(data==null||!Arrays.asList("scoliosis-v1","scoliosis-v2").contains(data.get("schemaVersion"))||!(data.get("measurements") instanceof Map)||!(data.get("curves") instanceof List))throw invalid();
        for(Map.Entry<?,?> e:((Map<?,?>)data.get("measurements")).entrySet()){
            Map<?,?> measurement=measurement(e.getValue());
            if("risser".equals(e.getKey())&&"measured".equals(measurement.get("state"))){
                double n=((Number)measurement.get("value")).doubleValue();if(n<0||n>5||n!=Math.rint(n))throw invalid();
            }
        }
        Set<String> curves=new HashSet<>();
        for(Object o:(List<?>)data.get("curves")){
            Map<?,?> m=measurement(o);
            if("measured".equals(m.get("state"))){
                if(!nonempty(m,"segment")||!Arrays.asList("左","右").contains(m.get("convexity"))||!nonempty(m,"upper")||!nonempty(m,"apex")||!nonempty(m,"lower"))throw invalid();
                double n=((Number)m.get("value")).doubleValue();if(n<0||n>180)throw invalid();
            }
            if(nonempty(m,"segment")&&Arrays.asList("左","右").contains(m.get("convexity"))&&!curves.add(String.valueOf(m.get("segment")).trim()+"|"+m.get("convexity")))throw invalid();
        }
    }
    private static Map<?,?> measurement(Object o){
        if(!(o instanceof Map))throw invalid();Map<?,?> m=(Map<?,?>)o;
        Object state=m.get("state"),value=m.get("value");
        if(!Arrays.asList("unmeasured","insufficient","unreadable","measured").contains(state))throw invalid();
        if("measured".equals(state)){
            if(!(value instanceof Number)||!Double.isFinite(((Number)value).doubleValue())||!nonempty(m,"date")||!nonempty(m,"method")||!nonempty(m,"source"))throw invalid();
            try{LocalDate.parse(String.valueOf(m.get("date")));}catch(Exception e){throw invalid();}
        }else if(value!=null)throw invalid();
        return m;
    }
    private static boolean nonempty(Map<?,?> m,String k){return m.get(k) instanceof String&&!String.valueOf(m.get(k)).trim().isEmpty();}
    private static ServiceException invalid(){return new ServiceException(400,"侧弯实测数据须有日期、方法、来源；未测不可填写数值，弯段及方向须唯一");}
}
