// OpenAI-compatible fixture. Only mounted by the integration workflow.
import {createServer} from 'node:http'
let calls=0
createServer(async(req,res)=>{
  if(req.url==='/count')return res.end(String(calls))
  calls++
  let text=''
  for await(const chunk of req)text+=chunk
  const body=JSON.parse(text)
  const q=body.messages.at(-1).content
  if(req.url!=='/v1/chat/completions'||!req.headers.authorization||
    body.tool_choice!=='required'||body.parallel_tool_calls!==false||body.tools.length!==5||
    body.tools.some(t=>!t.function.strict||Object.keys(t.function.parameters.properties).length)||
    text.includes('customer_id')||/[a-f0-9]{8}-[a-f0-9]{4}-/i.test(text))return res.writeHead(400).end()
  if(q.includes('outage'))return res.writeHead(503).end()
  if(q.includes('timeout'))return
  const name=q.includes('inject')?'get_order_details':q.includes('invalid')?'delete_order':
    q.includes('late')?'classify_delay_reason':q.includes('picked')?'get_order_timeline':
    q.includes('where')?'get_rider_location':(q.includes('arrive')||q==='check progress')?'get_order_eta':'get_order_details'
  res.setHeader('Content-Type','application/json')
  res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'DELIVERED in 999 minutes',
    tool_calls:[{id:'call_1',type:'function',function:{name,arguments:q.includes('inject')?
      '{"order_id":"another-customer"}':'{}'}}]}}]}))
}).listen(8080,'0.0.0.0')
