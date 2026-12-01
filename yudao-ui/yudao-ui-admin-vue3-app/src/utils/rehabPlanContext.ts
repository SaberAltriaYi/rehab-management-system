/** Resolve the patient / episode / source assessment chain before presenting a plan.
 * All reads use the caller's existing patient-scoped APIs. No authority is inferred from URL IDs.
 */
type EntityId = number | string
type Episode = { id: EntityId; patientId: EntityId; status?: string; episodeNo?: string }
type Assessment = { id: EntityId; patientId: EntityId; episodeId: EntityId; assessmentNo?: string }
type Context = { patientId?: number; episodeId?: number; sourceAssessmentId?: number }
type Reads = {
  episodes: (patientId: number) => Promise<Episode[]>
  episode: (id: number) => Promise<Episode>
  assessments: (patientId: number, episodeId: number) => Promise<Assessment[]>
  assessment: (id: number) => Promise<Assessment>
}

export const validContextId = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))) return undefined
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}
const same = (left: unknown, right: unknown) => validContextId(left) === validContextId(right)

export async function resolvePlanContext(requested: Context, reads: Reads) {
  const patientId = validContextId(requested.patientId)
  const empty = { episodeId: undefined as number | undefined, sourceAssessmentId: undefined as number | undefined,
    episodes: [] as Episode[], assessments: [] as Assessment[], issue: '' }
  if (!patientId) return { ...empty, issue: requested.episodeId || requested.sourceAssessmentId ? '缺少有效患者编号，请重新选择。' : '' }
  const episodes = (await reads.episodes(patientId)).filter(row => same(row.patientId, patientId))
  const requestedEpisode = validContextId(requested.episodeId)
  const requestedAssessment = validContextId(requested.sourceAssessmentId)
  let episode = requestedEpisode ? episodes.find(row => same(row.id, requestedEpisode)) : undefined
  if (requestedEpisode && !episode) {
    const exact = await reads.episode(requestedEpisode)
    if (exact && same(exact.id, requestedEpisode) && same(exact.patientId, patientId)) {
      episode = exact
      episodes.push(exact)
    }
  }
  if (requestedEpisode && !episode) {
    return { ...empty, episodes, issue: '来源疗程与患者不一致，请返回原评估核对。' }
  }
  if (!episode && !requestedAssessment) episode = episodes.find(row => row.status === 'active')
  const episodeId = validContextId(episode?.id)
  if (!episodeId) return { ...empty, episodes, issue: requestedAssessment ? '来源评估缺少对应疗程，请返回原评估核对。' : '' }

  const assessments = (await reads.assessments(patientId, episodeId))
    .filter(row => same(row.patientId, patientId) && same(row.episodeId, episodeId))
  let assessment = requestedAssessment ? assessments.find(row => same(row.id, requestedAssessment)) : undefined
  if (requestedAssessment && !assessment) {
    const exact = await reads.assessment(requestedAssessment)
    if (exact && same(exact.id, requestedAssessment) && same(exact.patientId, patientId) && same(exact.episodeId, episodeId)) {
      assessment = exact
      assessments.push(exact)
    }
  }
  if (requestedAssessment && !assessment) {
    return { ...empty, episodes, episodeId, assessments, issue: '来源评估与患者或疗程不一致，请返回原评估核对。' }
  }
  return { episodes, episodeId, assessments, sourceAssessmentId: validContextId(assessment?.id), issue: '' }
}
