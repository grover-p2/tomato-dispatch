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
function integer(name:string,fallback:number){
  const value=number(name,fallback,1,100000)
  if(!Number.isInteger(value))throw Error('Expected integer for '+name)
  return value
}
export const features={
  rateLimits:flag('ENABLE_RATE_LIMITS'),
  batching:flag('ENABLE_SMART_BATCHING'),
  surge:flag('ENABLE_SURGE'),
  pickupKm:number('BATCH_PICKUP_KM',2,0,100),
  dropKm:number('BATCH_DROP_KM',3,0,100),
  maxDetourSeconds:number('BATCH_MAX_DETOUR_SECONDS',300,0,3600),
  minDemand:integer('SURGE_MIN_DEMAND',4),
  demandRatio:number('SURGE_DEMAND_RATIO',1.5,1,100)
}

// Explicit deployment setting takes precedence over the legacy local flag.
export const evaluation=(process.env.ENABLE_EVAL_ENDPOINTS??process.env.ENABLE_EVAL)==='true'
