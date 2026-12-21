import {setTimeout as sleep} from 'node:timers/promises'
import pg from 'pg'
import {ensure,type Order} from './domain.js'

export function env(name:string){
  const value=process.env[name]
  if(!value)throw Error('Missing '+name)
  return value
}
export const pool=new pg.Pool({connectionString:env('DATABASE_URL'),max:16,
  connectionTimeoutMillis:3000,statement_timeout:5000,idle_in_transaction_session_timeout:8000})
pool.on('error',e=>console.error('Idle database connection lost',e.message))
export type Client=pg.PoolClient
export async function tx<T>(fn:(c:Client)=>Promise<T>){
  // Retry only a confirmed PostgreSQL abort. Never replay an ambiguous COMMIT.
  for(let attempt=0;;attempt++){
    try{return await transaction(fn)}
    catch(e){
      const code=(e as {code?:string}).code
      if(attempt>=3||(code!=='40P01'&&code!=='40001'))throw e
      console.warn('Retrying aborted transaction',code,attempt+1)
      await sleep((10+Math.random()*30)*2**attempt)
    }
  }
}
async function transaction<T>(fn:(c:Client)=>Promise<T>){
  const c=await pool.connect()
  try{
    await c.query('BEGIN')
    const result=await fn(c)
    await c.query('COMMIT')
    return result
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{})
    throw e
  }finally{c.release()}
}
export async function getOrder(id:string,c?:Client):Promise<Order>{
  if(c)await c.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE',[id])
  const {rows}=await (c??pool).query('SELECT * FROM details WHERE id=$1',[id])
  ensure(rows.length,404,'Order not found')
  const {idem,...row}=rows[0]
  return {...row,total:Number(row.total)}
}

