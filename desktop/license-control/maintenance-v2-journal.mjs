// Isolated SQLite journal prototype for accepted V2 commands.
// An independent authenticated coordinator supplies the trusted floor;
// this local DB must never be its own authority after restore. No live
// database, service, signing key, or admission configuration is used.
import { DatabaseSync } from 'node:sqlite'
import { acceptCommand, inspectCheckpoint } from './maintenance-v2-contract.mjs'

export class MaintenanceJournal {
  constructor(file) {
    this.db=new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS accepted_commands(
        revision INTEGER PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        body BLOB NOT NULL,
        signature BLOB NOT NULL,
        accepted_at INTEGER NOT NULL
      ) STRICT;`)
  }
  latest() {
    const row=this.db.prepare('SELECT revision,digest,body,signature,accepted_at FROM accepted_commands ORDER BY revision DESC LIMIT 1').get()
    if (!row) return null
    return {floor:{revision:row.revision,digest:row.digest},
      checkpoint:{body:Buffer.from(row.body),signature:Buffer.from(row.signature),acceptedAt:row.accepted_at}}
  }
  inspect({trustedFloor,publicKey,deployment}) {
    try {
      const local=this.latest()
      return inspectCheckpoint({checkpoint:local?.checkpoint,floor:trustedFloor,publicKey,deployment})
    } catch {
      return {mode:'FROZEN',trusted:false,reason:'JOURNAL_UNREADABLE'}
    }
  }
  accept({trustedFloor,...args}) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const local=this.latest()
      // A missing or rolled-back local journal cannot silently become a
      // fresh installation. An ahead-of-coordinator journal needs explicit
      // reconciliation before it can accept the next command.
      if (Boolean(local)!==Boolean(trustedFloor) || (local &&
          (local.floor.revision!==trustedFloor.revision || local.floor.digest!==trustedFloor.digest))) {
        // A lost receipt may leave a local journal exactly one step ahead.
        // Recover only that already accepted intent; never accept another
        // command or authorize writes while the common floor disagrees.
        if (local && trustedFloor && local.floor.revision===trustedFloor.revision+1) {
          const observed=inspectCheckpoint({checkpoint:local.checkpoint,floor:local.floor,
            publicKey:args.publicKey,deployment:args.deployment})
          if (observed.trusted && observed.previousDigest===trustedFloor.digest) {
            const replay=acceptCommand({...args,checkpoint:local.checkpoint,floor:local.floor})
            if (replay.replayed) {
              this.db.exec('COMMIT')
              return {...replay,awaitingCoordinator:true}
            }
          }
        }
        throw new Error('JOURNAL_FLOOR_MISMATCH')
      }
      const result=acceptCommand({...args,checkpoint:local?.checkpoint,floor:trustedFloor})
      if (!result.replayed) {
        this.db.prepare('INSERT INTO accepted_commands VALUES(?,?,?,?,?)').run(
          result.floor.revision,result.floor.digest,result.checkpoint.body,
          result.checkpoint.signature,result.checkpoint.acceptedAt)
      }
      this.db.exec('COMMIT')
      // This is only a durable local acceptance receipt. It is not a
      // certificate that the coordinator committed the global transition.
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() { this.db.close() }
}
