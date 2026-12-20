import {createHmac,timingSafeEqual} from 'node:crypto'
import {actor,check,one,run,atomic,order} from './store.js'

const key=process.env.JWT_SECRET
const secret=process.env.WEBHOOK_SECRET
check(key?.length>=32 && secret && secret!==key,500,'Set independent JWT_SECRET (32+ characters) and WEBHOOK_SECRET')
const mac=(k,body)=>createHmac('sha256',k).update(body).digest('base64url')
const encode=obj=>Buffer.from(JSON.stringify(obj)).toString('base64url')
const header=encode({alg:'HS256',typ:'JWT'})
function equal(a,b) {
  const x=Buffer.from(a), y=Buffer.from(b)
  return x.length===y.length && timingSafeEqual(x,y)
}
export function token(sub,role) {
  const payload=encode({sub,role,exp:Math.floor(Date.now()/1000)+86400,iss:'tomato'})
  return header+'.'+payload+'.'+mac(key,header+'.'+payload)
}
export function authenticate(auth='') {
  const match=/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(auth)
  check(match && match[1]===header && equal(match[3],mac(key,header+'.'+match[2])),401,'Invalid bearer token')
  const {sub,role,exp,iss}=JSON.parse(Buffer.from(match[2],'base64url'))
  check(iss==='tomato' && exp>Date.now()/1000 && actor(sub)?.role===role,401,'Invalid or expired token')
  return {id:sub,role,exp}
}
export function payment(raw,sig='',parse) {
  const match=/^t=(\d{10}),\s*v1=([0-9a-fA-F]{64})$/.exec(sig)
  check(match && Math.abs(Date.now()/1000-Number(match[1]))<=300,401,'Invalid signature or stale timestamp')
  const expected=createHmac('sha256',secret).update(match[1]+'.').update(raw).digest('hex')
  check(equal(expected,match[2].toLowerCase()),401,'Invalid signature')
  const {id,type,data}=parse(raw)
  check(typeof id==='string' && id.trim() && id.length<=200 && type==='payment.succeeded'
    && typeof data?.order_id==='string' && Number.isSafeInteger(data.amount),400,'Invalid payment event')
  return atomic(()=>{
    check(!one('SELECT 1 FROM payments WHERE id=?',id),409,'Event already processed')
    const o=order(data.order_id)
    check(o,404,'Order not found')
    check(o.total===data.amount,422,'Incorrect amount')
    check(!o.paid && o.status==='PLACED',409,'Order cannot be paid')
    run('INSERT INTO payments VALUES(?,?)',id,o.id)
    run('UPDATE orders SET paid=1,changed=? WHERE id=?',Date.now(),o.id)
    return order(o.id)
  })
}

