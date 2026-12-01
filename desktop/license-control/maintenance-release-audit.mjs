// Match the prior release authorization to the signed COMMIT_NORMAL intent.
// Its digest binds deployment, operation and revision. This readback is
// evidence only; the coordinator still requires a fresh strong-owner audit.
export function matchesReleaseAudit(result,expected){
  if(result?.integrityVerified!==true||!Array.isArray(result.audit))return false
  return result.audit.some(row=>row.action==='MAINTENANCE_V2_RELEASE_NORMAL'&&
    row.subject==='revision:'+expected.revision+':'+expected.digest.slice(0,16)&&
    row.details?.digest===expected.digest&&row.details?.mode==='NORMAL'&&
    row.details?.evidenceDigest===expected.evidenceDigest&&
    Number.isSafeInteger(row.occurredAt)&&
    Math.abs(row.occurredAt-expected.issuedAt*1000)<=5000)
}
