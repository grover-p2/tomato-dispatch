import {createServer} from 'node:http'
import {once} from 'node:events'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {trackOrder} from '../scripts/track.mjs'

test('client reconnects after EOF with bearer header and stops on terminal state',async t=>{
  let requests=0
  const server=createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer customer')return res.writeHead(401).end()
    requests++
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('retry: 1000\n\n: heartbeat\n\ndata: {"status":"')
    res.end((requests===1?'READY':'DELIVERED')+'"}\n\n')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const url='http://127.0.0.1:'+server.address().port
  const result=[]
  for await(const x of trackOrder(url,'customer',AbortSignal.timeout(5000)))result.push(x.status)
  assert.deepEqual(result,['READY','DELIVERED'])
  assert.equal(requests,2)
  await assert.rejects(trackOrder(url,'other',AbortSignal.timeout(3000)).next(),/401/)
})
