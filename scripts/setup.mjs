import {writeFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
const key=()=>randomBytes(32).toString('hex')
writeFileSync('.env',['JWT_SECRET='+key(),'PG_PASSWORD='+key(),'ENABLE_EVAL=true',
  'WEBHOOK_SECRET=whsec_aiopen_r2_test','SURGE_RADIUS_KM=8'].join('\n'),{flag:'wx',mode:0o600})