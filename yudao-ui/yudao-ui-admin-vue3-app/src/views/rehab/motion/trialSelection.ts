/** A delayed response for another trial or analysis revision must never be rendered. */
export function currentTrialRequest(request: number, current: number, trial: string, selected?: string) {
  return request === current && !!trial && trial === selected
}

export function uniqueTrial<T extends { opencapTrialName?: string }>(trials: T[], name?: string): T | undefined {
  if (!name) return undefined
  const matches = trials.filter(t => t.opencapTrialName === name)
  return matches.length === 1 ? matches[0] : undefined
}

/** Only explicitly associated files; do not guess a trial from a video filename. */
export function videosForTrial<T extends { fileKind: string; trialName?: string }>(
  files: T[], name: string | undefined, consent: boolean
): T[] {
  return consent && name ? files.filter(f => f.fileKind === 'video' && f.trialName === name) : []
}
