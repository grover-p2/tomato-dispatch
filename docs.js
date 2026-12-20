const str={type:'string'}, integer={type:'integer'}, num={type:'number'}
const obj=(properties,required=Object.keys(properties))=>({type:'object',properties,required})
const point=obj({lat:{...num,minimum:-90,maximum:90},lng:{...num,minimum:-180,maximum:180}})
const arr=items=>({type:'array',items})
const actor=obj({id:str,token:str})
const order=obj({id:str,status:str,total:integer,paid:{type:'boolean'},restaurant_id:str,
  customer_id:str,rider_id:{...str,nullable:true},delivery_location:point,location:{...point,nullable:true},
  eta_seconds:{...integer,nullable:true},created_at:str,updated_at:str})
const json=schema=>({'application/json':{schema}})
const paths={}
function add(method,path,summary,input,out=order,{header,open=false,sse=false,example}={}){
  const parameters=Array.from(path.matchAll(/\{(\w+)\}/g),m=>({name:m[1],in:'path',required:true,schema:str}))
  if(header) parameters.push({name:header,in:'header',required:true,schema:str})
  const content=sse?{'text/event-stream':{schema:str}}:json(out)
  const responses={200:{description:'Success',content},default:{description:'Request failed',
    content:json(obj({error:obj({code:integer,message:str})}))}}
  if(path==='/orders') responses[201]={description:'Created',content}
  paths['/api'+path]={[method]:{summary,parameters,security:open?[]:[{jwt:[]}],responses,
    ...(input?{requestBody:{required:true,content:json({...input,example})}}:{})}}
}
const near={lat:28.61,lng:77.21}
add('post','/eval/actors','Create test identities when ENABLE_EVAL=true',
  obj({riders:integer,restaurants:integer,customers:integer,near:point,rider_capacity:integer}),
  obj({riders:arr(obj({id:str,token:str,capacity:integer})),restaurants:arr(actor),customers:arr(actor)}),
  {open:true,example:{riders:2,restaurants:1,customers:1,near,rider_capacity:2}})
add('post','/orders','Customer · place order in integer minor units',
  obj({restaurant_id:str,total:integer,delivery_location:point},['restaurant_id','total']),order,
  {header:'Idempotency-Key',example:{restaurant_id:'RESTAURANT_ID',total:12500,delivery_location:near}})
add('post','/payments/webhook','Provider · t=seconds,v1=hex HMAC-SHA256 of timestamp.rawBody',
  obj({id:str,type:{enum:['payment.succeeded'],type:'string'},data:obj({order_id:str,amount:integer})}),order,
  {open:true,header:'X-Signature',example:{id:'evt-1',type:'payment.succeeded',data:{order_id:'ORDER_ID',amount:12500}}})
add('post','/orders/{id}/status','Restaurant accepts paid order and marks ready. Assigned rider picks up and delivers.',
  obj({status:{type:'string',enum:['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}}))
add('get','/orders/{id}','Participants · read order')
add('get','/orders/{id}/track','Customer · SSE order snapshots including location and ETA',null,order,{sse:true})
add('post','/riders/{id}/location','Rider · ping every 5 seconds',point,obj({ok:{type:'boolean'}}),{example:near})
add('get','/riders/{id}/offers','Rider · pending offers',null,obj({offers:arr(obj({offer_id:str,order_id:str,expires_at_ms:integer}))}))
add('get','/riders/{id}/route','Rider · suggested pickup and delivery sequence',null,
  obj({distance_km:num,stops:arr(obj({action:str,lat:num,lng:num,order_id:str,eta_seconds:integer}))}))
add('post','/riders/{id}/offers/{offerId}/accept','Rider · accept within 30 seconds')
add('post','/support/ask','Customer · ask about tracking or delays',obj({order_id:str,question:str}),
  obj({answer:str,status:str,intent:str,delay_reason:str,tool_calls:arr(str)}),
  {example:{order_id:'ORDER_ID',question:'Why is it late?'}})
add('get','/ops/delays','Admin · oldest 500 active orders',null,obj({orders:arr(obj({order_id:str,status:str,delay_reason:str}))}))
export const spec={openapi:'3.0.3',info:{title:'Tomato Dispatch',version:'1.0.0'},paths,
  components:{securitySchemes:{jwt:{type:'http',scheme:'bearer',bearerFormat:'JWT'}}}}
export const docs=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tomato | API reference</title><style>
body{max-width:920px;margin:5vh auto;padding:0 5%;background:#faf8f3;color:#252421;font:16px/1.55 system-ui}
h1{font-size:clamp(32px,6vw,60px);letter-spacing:-.055em;margin:10px 0}
b,a{color:#b32b19}details{padding:18px 8px;border-top:1px solid #dcd7cc}
summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}code{display:inline-block;width:58px;color:#ad3116}
pre{background:#242625;color:#f1f1e4;overflow:auto;padding:18px;border-radius:8px;font-size:14px}
small{color:#68635c}header{margin-bottom:36px}</style>
<header><b>● TOMATO</b> &nbsp; / &nbsp; DELIVERY PLATFORM
<h1>Dispatch API</h1>Use Authorization: Bearer &lt;token&gt; on protected routes. Send JSON request bodies.
<br><a href="/openapi.json">OpenAPI 3.0.3 ↗</a></header>
${Object.entries(paths).map(([path,methods])=>{
  const [m,op]=Object.entries(methods)[0]
  const schema=op.requestBody?.content['application/json'].schema
  return '<details><summary><code>'+m.toUpperCase()+'</code>'+path+'</summary><p>'+op.summary+'</p><small>'+
    (op.security.length?'Bearer JWT':'Public endpoint')+op.parameters.map(p=>' · '+p.in+' '+p.name).join('')+
    '</small>'+(schema?'<pre>'+JSON.stringify(schema.example||schema,null,2)+'</pre>':'')+
    '<details><summary>Responses</summary><pre>'+JSON.stringify(op.responses,null,2)+'</pre></details></details>'
}).join('')}</html>`
