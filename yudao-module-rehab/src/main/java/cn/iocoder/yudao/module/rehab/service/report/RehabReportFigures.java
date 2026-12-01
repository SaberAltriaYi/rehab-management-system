package cn.iocoder.yudao.module.rehab.service.report;

import cn.hutool.crypto.digest.DigestUtil;
import cn.iocoder.yudao.module.rehab.service.assessment.RehabAssessmentService;
import cn.iocoder.yudao.module.rehab.controller.admin.assessment.vo.RehabAssessmentAttachmentRespVO;
import java.awt.image.BufferedImage;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import javax.imageio.*;
import javax.imageio.stream.ImageInputStream;
import static cn.iocoder.yudao.framework.common.exception.util.ServiceExceptionUtil.exception;
import static cn.iocoder.yudao.module.rehab.enums.ErrorCodeConstants.REPORT_CLINICAL_FIGURE_INVALID;

/** Explicit opt-in, report-owned immutable image copies. No remote URL or client path. */
final class RehabReportFigures {
    private static final int LIMIT = 1024 * 1024;
    private RehabReportFigures() {}
    static List<Long> normalize(List<Long> ids) {
        if (ids == null || ids.isEmpty()) return Collections.emptyList();
        if (ids.size() > 3 || ids.stream().anyMatch(id -> id == null || id <= 0)
                || new HashSet<>(ids).size() != ids.size()) throw exception(REPORT_CLINICAL_FIGURE_INVALID);
        List<Long> sorted = new ArrayList<>(ids); Collections.sort(sorted); return sorted;
    }
    static List<Map<String,Object>> capture(RehabAssessmentService assessments, Long assessment, Long user,
            Long patient, Long report, List<Long> ids, String storage) {
        if (ids.isEmpty()) return Collections.emptyList();
        Map<Long,RehabAssessmentAttachmentRespVO> allowed = new HashMap<>();
        for (RehabAssessmentAttachmentRespVO a : assessments.getAttachmentList(assessment,user)) allowed.put(a.getId(),a);
        List<Map<String,Object>> result = new ArrayList<>();
        int total = 0;
        try {
            for (Long id : ids) {
                RehabAssessmentAttachmentRespVO a = allowed.get(id);
                if (a == null || !Objects.equals(a.getAssessmentId(),assessment) || a.getFileSize() == null
                        || a.getFileSize() > LIMIT || a.getFileName() == null
                        || !a.getFileName().toLowerCase(Locale.ROOT).matches(".*\\.(png|jpg|jpeg)"))
                    throw exception(REPORT_CLINICAL_FIGURE_INVALID);
                byte[] original = assessments.downloadAttachment(id,user).getContent();
                byte[] png = checkedPng(original);
                total += png.length;
                if (total > LIMIT) throw exception(REPORT_CLINICAL_FIGURE_INVALID);
                String hash = DigestUtil.sha256Hex(png);
                Path dir = Paths.get(storage,"reports",patient.toString(),"figures");
                Files.createDirectories(dir);
                Path dest = checkedPath(storage,patient,report,id,hash);
                Files.write(dest,png,StandardOpenOption.CREATE_NEW,StandardOpenOption.WRITE);
                Map<String,Object> meta = new LinkedHashMap<>();
                meta.put("patientId",patient); meta.put("reportId",report); meta.put("attachmentId",id);
                meta.put("caption","临床附图 · "+a.getFileName()+"（"+a.getModuleType()+"）");
                meta.put("sha256",hash); meta.put("originalSha256",DigestUtil.sha256Hex(original));
                result.add(meta);
            }
        } catch (IOException | RuntimeException ex) {
            // No partial report is accepted. Original uploads are never touched.
            for (Map<String,Object> meta : result) {
                try { Files.deleteIfExists(checkedPath(storage,patient,report,
                        ((Number)meta.get("attachmentId")).longValue(),String.valueOf(meta.get("sha256")))); }
                catch (IOException ignored) {}
            }
            throw exception(REPORT_CLINICAL_FIGURE_INVALID);
        }
        return result;
    }
    static byte[] checkedPng(byte[] raw) throws IOException {
        if (raw == null || raw.length == 0 || raw.length > LIMIT) throw new IOException("image size");
        try (ImageInputStream in = ImageIO.createImageInputStream(new ByteArrayInputStream(raw))) {
            if (in == null) throw new IOException("image format");
            Iterator<ImageReader> readers = ImageIO.getImageReaders(in);
            if (!readers.hasNext()) throw new IOException("image format");
            ImageReader reader = readers.next();
            try {
                if (!Arrays.asList("png","jpeg","jpg").contains(reader.getFormatName().toLowerCase(Locale.ROOT))) throw new IOException("image format");
                reader.setInput(in,true,true);
                int w=reader.getWidth(0),h=reader.getHeight(0);
                if(w<1||h<1||(long)w*h>4_000_000)throw new IOException("image dimensions");
                BufferedImage image=reader.read(0);
                ByteArrayOutputStream bytes=new ByteArrayOutputStream();
                if(!ImageIO.write(image,"png",bytes)||bytes.size()>LIMIT)throw new IOException("encoded image size");
                return bytes.toByteArray();
            } finally { reader.dispose(); }
        }
    }
    private static Path checkedPath(String storage,Long patient,Long report,Long attachment,String hash) throws IOException {
        if(patient<=0||report<=0||attachment<=0||!hash.matches("[a-f0-9]{64}"))throw new IOException("figure identity");
        Path root=Paths.get(storage).toRealPath();
        Path dir=root.resolve("reports").resolve(patient.toString()).resolve("figures").toRealPath();
        if(!dir.startsWith(root))throw new IOException("figure scope");
        Path path=dir.resolve(report+"-"+attachment+"-"+hash+".png");
        if(Files.isSymbolicLink(path))throw new IOException("figure symlink");
        return path;
    }
    static Map<String,Object> materialize(Map<String,Object> payload,String storage) throws IOException {
        Object figures=payload.get("clinicalFigures");
        if(figures==null)return payload;
        if(!(figures instanceof List)||((List<?>)figures).size()>3)throw new IOException("figure metadata");
        List<Map<String,Object>> rendered=new ArrayList<>(); int total=0;
        for(Object item:(List<?>)figures) {
            if(!(item instanceof Map))throw new IOException("figure metadata");
            Map<?,?> m=(Map<?,?>)item;
            Long patient=Long.valueOf(String.valueOf(m.get("patientId"))),report=Long.valueOf(String.valueOf(m.get("reportId"))),id=Long.valueOf(String.valueOf(m.get("attachmentId")));
            String hash=String.valueOf(m.get("sha256"));
            Path path=checkedPath(storage,patient,report,id,hash);
            if(!Files.isRegularFile(path)||Files.size(path)>LIMIT)throw new IOException("figure missing");
            byte[] bytes=Files.readAllBytes(path); total+=bytes.length;
            if(total>LIMIT||!DigestUtil.sha256Hex(bytes).equals(hash))throw new IOException("figure integrity");
            Map<String,Object> r=new LinkedHashMap<>();r.put("caption",m.get("caption"));r.put("bytes",bytes);rendered.add(r);
        }
        Map<String,Object> copy=new LinkedHashMap<>(payload);copy.put("renderFigures",rendered);return copy;
    }
}
