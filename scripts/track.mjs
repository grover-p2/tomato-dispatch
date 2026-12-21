// A fetch-based SSE reader for Tomato's single-line, full-state messages.
import {setTimeout as sleep} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

export async function* trackOrder(url,token,signal){
  let retry=3000
  while(!signal?.aborted){
    const connection=new AbortController()
    const reset=()=>setTimeout(()=>connection.abort(),35000)
    let watchdog=reset()
    let permanent=false
    try{
      const res=await fetch(url,{headers:{Authorization:'Bearer '+token,Accept:'text/event-stream'},
        redirect:'error',signal:signal?AbortSignal.any([signal,connection.signal]):connection.signal})
      if(!res.ok||!res.headers.get('content-type')?.startsWith('text/event-stream')){
        permanent=res.status<500&&res.status!==429
        throw Error('Tracking rejected (HTTP '+res.status+')')
      }
      let pending=''
      for await(const chunk of res.body.pipeThrough(new TextDecoderStream())){
        clearTimeout(watchdog)
        watchdog=reset()
        const messages=(pending+chunk).split('\n\n')
        pending=messages.pop()
        for(const message of messages){
          if(/^retry: \d+$/.test(message))retry=Math.max(1000,Number(message.slice(7)))
          if(!message.startsWith('data: '))continue
          const state=JSON.parse(message.slice(6))
          yield state
          if(['DELIVERED','CANCELLED'].includes(state.status))return
        }
      }
    }catch(e){
      if(permanent)throw e
      if(signal?.aborted)return
    }finally{
      clearTimeout(watchdog)
      connection.abort()
    }
    await sleep(retry,undefined,{signal}).catch(e=>{if(!signal?.aborted)throw e})
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const {CUSTOMER_TOKEN,BASE_URL='http://127.0.0.1:3000'}=process.env
  const id=process.argv[2]
  if(!CUSTOMER_TOKEN||!id)throw Error('Supply CUSTOMER_TOKEN and run node scripts/track.mjs ORDER_UUID')
  for await(const state of trackOrder(BASE_URL+'/api/orders/'+encodeURIComponent(id)+'/track',CUSTOMER_TOKEN))
    console.log(JSON.stringify(state))
}
