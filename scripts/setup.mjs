import {writeFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
const key=()=>randomBytes(32).toString('hex')
const enabled=process.argv.includes('--eval')
const webhook=process.env.WEBHOOK_SECRET||key()
if(!/^[A-Za-z0-9_-]+$/.test(webhook))throw Error('Use a single-line URL-safe webhook secret')
writeFileSync('.env',['JWT_SECRET='+key(),'PG_PASSWORD='+key(),'ENABLE_EVAL_ENDPOINTS='+enabled,
  'WEBHOOK_SECRET='+webhook,'SURGE_RADIUS_KM=8'].join('\n')+'\n',{flag:'wx',mode:0o600})
console.log('Created .env with evaluation mode '+(enabled?'enabled':'disabled'))

