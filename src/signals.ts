import {redis} from './geo.js'

// Only a hint. Order state and the outbox commit together before notification.
// No order, rider or client-provided data goes on this channel.
export const channel='tomato:dispatch:wake'
export function signal(reason:'ready'|'capacity'){
  void redis.publish(channel,reason).catch(()=>console.warn('Dispatch wake missed, using SQL fallback'))
}

// One waiter per relay. Latch a burst that arrives while SQL or BullMQ is busy.
export class RelayWake {
  private pending=false
  private released=false
  private resume?:()=>void

  pulse(capacity=false){
    this.pending=true
    this.released ||= capacity
    this.resume?.()
  }
  take(){
    const released=this.released
    this.pending=false
    this.released=false
    return released
  }
  async wait(ms:number){
    if(this.pending)return
    await new Promise<void>(resolve=>{
      const done=()=>{
        clearTimeout(timer)
        this.resume=undefined
        resolve()
      }
      const timer=setTimeout(done,ms)
      this.resume=done
    })
  }
}
