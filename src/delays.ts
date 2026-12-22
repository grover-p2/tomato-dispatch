import type {State} from './domain.js'

export const reasons={
  PAYMENT_PENDING:'Payment has not been confirmed.',
  RESTAURANT_PREPARATION:'The restaurant accepted the order at least 20 minutes ago and has not marked it ready.',
  RIDER_UNAVAILABLE:'The last search found no available delivery partner for this order.',
  OFFER_TIMEOUT:'A rider offer reached its deadline without acceptance.',
  PICKUP_DELAY:'At least 10 minutes have passed since assignment without a pickup confirmation.',
  DELIVERY_DELAY:'At least 30 minutes have passed since pickup without a delivery confirmation.',
  RIDER_OFFLINE:'The assigned rider has not sent a location update for at least 60 seconds.',
  UNKNOWN:'There is not enough information to confirm a delay reason.'
}
export type Reason=keyof typeof reasons
export type Evidence={status:State,paid:boolean,rider_id:string|null,age_seconds:number,
  timed_out:boolean,empty_search:boolean,no_capacity?:boolean,route_blocked?:boolean,offline:boolean}
export function classify(o:Evidence):Reason{
  if(o.status==='CANCELLED'||o.status==='DELIVERED')return 'UNKNOWN'
  if(o.status==='PLACED'&&!o.paid)return 'PAYMENT_PENDING'
  if(!o.paid)return 'UNKNOWN'
  if(o.status==='ACCEPTED'&&o.age_seconds>=1200)return 'RESTAURANT_PREPARATION'
  if(o.status==='READY'&&!o.rider_id){
    if(o.timed_out)return 'OFFER_TIMEOUT'
    if(o.empty_search||o.no_capacity||o.route_blocked)return 'RIDER_UNAVAILABLE'
  }
  if(o.rider_id&&(o.status==='READY'||o.status==='PICKED_UP')){
    if(o.offline)return 'RIDER_OFFLINE'
    if(o.status==='READY'&&o.age_seconds>=600)return 'PICKUP_DELAY'
    if(o.status==='PICKED_UP'&&o.age_seconds>=1800)return 'DELIVERY_DELAY'
  }
  return 'UNKNOWN'
}
