import { DatabaseSync } from 'node:sqlite'
import { reservations } from '../../queue.ts'

process.once('message', ({ file, row, repo, owner }: any) => {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000')
  const queue = reservations(db, repo)
  process.once('message', () => {
    try {
      queue.claim([row], row.number, owner, owner, row.revision, row.scope)
      process.send('claimed')
    } catch (error) {
      if (!error.message.includes('unavailable')) throw error
      process.send('busy')
    } finally {
      db.close()
      process.disconnect()
    }
  })
  process.send('ready')
})
