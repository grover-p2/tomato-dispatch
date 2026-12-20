import {readFile,readdir} from 'node:fs/promises'
import {pool,tx} from './db.js'
try{
  await tx(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(901237)')
    await c.query('CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY)')
    for(const name of (await readdir('migrations')).filter(x=>x.endsWith('.sql')).sort()){
      if((await c.query('SELECT 1 FROM migrations WHERE name=$1',[name])).rowCount)continue
      await c.query(await readFile('migrations/'+name,'utf8'))
      await c.query('INSERT INTO migrations VALUES($1)',[name])
    }
  })
}finally{await pool.end()}