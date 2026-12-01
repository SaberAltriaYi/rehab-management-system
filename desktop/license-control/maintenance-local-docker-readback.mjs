// Local operator-owned Docker transport. No listener, credentials, policy
// writes or remote Docker context. Explicitly selected at installation time.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
const exec = promisify(execFile)
const ports = Object.freeze({ core: 48080, hep: 8088, motion: 8806 })
const services = Object.freeze(['staff', 'core', 'hep', 'motion'])
const IMAGE = /^sha256:[0-9a-f]{64}$/
const ID = /^[0-9a-f]{64}$/
const PROJECT = /^[a-z0-9][a-z0-9_-]{0,79}$/

export function createLocalDockerReadback({project, run, now = Date.now}) {
  if (typeof project !== 'string' || !PROJECT.test(project) || typeof run !== 'function') throw Error('LOCAL_DOCKER_CONFIG_INVALID')
  const snapshot = async () => {
    // Print only fields needed for identity; never inspect Env or mounts.
    const format = '{{.Id}}|{{.Image}}|{{.State.Running}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.HostConfig.NetworkMode}}'
    const raw = await run(['inspect', '--type', 'container', '--format', format, ...services.map(s => project+'-'+s+'-1')])
    const lines = raw.trim().split(/\r?\n/)
    if (lines.length !== services.length) throw Error('LOCAL_DOCKER_CONTAINER_SET')
    const rows = {}
    for (const line of lines) {
      const [id,image,running,p,s,network,...rest] = line.split('|')
      if (rest.length || !ID.test(id) || !IMAGE.test(image) || running !== 'true' ||
          p !== project || !services.includes(s) || rows[s]) throw Error('LOCAL_DOCKER_IDENTITY')
      rows[s] = {id,image,network}
    }
    if (Object.keys(ports).some(s => rows[s].network !== 'container:'+rows.staff.id)) throw Error('LOCAL_DOCKER_NETWORK_ANCHOR')
    return rows
  }
  const stable = (a,b) => services.every(s => a[s].id===b[s].id && a[s].image===b[s].image && a[s].network===b[s].network)
  const read = async (before, service, local) => {
    if (!Object.hasOwn(ports,service)) throw Error('LOCAL_DOCKER_PEER_INVALID')
    const raw = await run(['exec',before.staff.id,'curl','-fsS','--noproxy','*','--max-time','2',
      'http://127.0.0.1:'+ports[service]+'/internal/v6/maintenance/'+(local?'local-status':'status')])
    if (Buffer.byteLength(raw)>8192) throw Error('LOCAL_DOCKER_READBACK_SIZE')
    const b=JSON.parse(raw), timestamp=b.observed_at_ms
    if (b.scope!==(local?'LOCAL_EVIDENCE_ONLY':'EFFECTIVE_ADMISSION') ||
        !Number.isSafeInteger(timestamp) || Math.abs(now()-timestamp)>5000) throw Error('LOCAL_DOCKER_READBACK_SCOPE_OR_AGE')
    return {service,schema:b.schema,deployment:b.deployment,mode:b.mode,trusted:b.trusted,
      revision:b.revision,digest:b.digest,operationId:b.operation_id}
  }
  return {
    async maintenancePeerReadback() {
      const before=await snapshot()
      const rows=await Promise.all(Object.keys(ports).map(s=>read(before,s,true)))
      if (!stable(before,await snapshot())) throw Error('LOCAL_DOCKER_RUNTIME_CHANGED')
      return rows
    },
    async maintenanceStatusReadback(service) {
      const before=await snapshot(), row=await read(before,service,false)
      if (!stable(before,await snapshot())) throw Error('LOCAL_DOCKER_RUNTIME_CHANGED')
      return row
    },
    async maintenanceBuildObservations() {
      const rows=await snapshot(), observedAt=now()
      return Object.fromEntries(services.map(s=>[s,{id:rows[s].image,kind:'实际运行容器 image ID（本地 Docker 读回）',observedAt}]))
    }
  }
}

export function localDockerReadbackFromEnvironment(env=process.env) {
  if (env.REHAB_MAINTENANCE_V2_ENABLED!=='true') return {}
  const project=env.REHAB_R41_OWNER_DOCKER_PROJECT
  const socket=env.REHAB_R41_OWNER_DOCKER_SOCKET
  const executable=env.REHAB_R41_OWNER_DOCKER_EXECUTABLE
  if (!project && !socket && !executable) return {}
  if (!PROJECT.test(project??'') || !socket || !executable ||
      !isAbsolute(socket) || !isAbsolute(executable)) throw Error('LOCAL_DOCKER_CONFIG_INVALID')
  const localSocket=realpathSync(socket), localExecutable=realpathSync(executable)
  if (!statSync(localSocket).isSocket() || !statSync(localExecutable).isFile() ||
      basename(localExecutable)!=='docker') throw Error('LOCAL_DOCKER_CONFIG_INVALID')
  // Do not pass Owner vault/MFA/policy configuration to Docker subprocesses.
  const childEnv=Object.fromEntries(['HOME','PATH','TMPDIR','LANG','LC_ALL'].filter(k=>typeof env[k]==='string').map(k=>[k,env[k]]))
  return createLocalDockerReadback({project,run:async args=>{
    const {stdout}=await exec(localExecutable,['--host','unix://'+localSocket,...args],
      {encoding:'utf8',timeout:3500,maxBuffer:32768,env:childEnv})
    return stdout
  }})
}
