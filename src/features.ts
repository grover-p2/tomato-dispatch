function flag(name:string){
  const raw=process.env[name]??'true'
  if(raw!=='true'&&raw!=='false')throw Error('Expected true or false for '+name)
  return raw==='true'
}
function number(name:string,fallback:number,min:number,max:number){
  const n=Number(process.env[name]??fallback)
  if(!Number.isFinite(n)||n<min||n>max)throw Error('Invalid '+name)
  return n
}
export const features={
  rateLimits:flag('ENABLE_RATE_LIMITS'),
  batching:flag('ENABLE_SMART_BATCHING'),
  surge:flag('ENABLE_SURGE'),
  pickupKm:number('BATCH_PICKUP_KM',2,0,100),
  dropKm:number('BATCH_DROP_KM',3,0,100),
  maxDetourSeconds:number('BATCH_MAX_DETOUR_SECONDS',300,0,3600),
  minDemand:number('SURGE_MIN_DEMAND',4,1,100000),
  demandRatio:number('SURGE_DEMAND_RATIO',1.5,1,100)
}
