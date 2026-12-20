import {randomBytes} from 'node:crypto'
import {writeFileSync} from 'node:fs'
writeFileSync('.env.local',[
  'JWT_SECRET='+randomBytes(48).toString('hex'),
  'WEBHOOK_SECRET=whsec_aiopen_r2_test',
  'ENABLE_EVAL=true'
].join('\n'),{flag:'wx',mode:0o600})
console.log('Evaluation configuration created. Run npm run dev.')
