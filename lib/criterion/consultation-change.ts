import {env} from '../runtime';
import {HttpError} from './app-error';
import {recordNotice} from './consultation-mail';
import {changeText} from './consultation-notices';
import {chatEvent} from './chat-events';

// The caller owns a SQLite transaction. Share the original receipts, attendance,
// chat and email rules across providers, only once a change has been verified.
export function persistChange(id:string,actor:string,requestId:string,version:number,
    side:'reviewer'|'customer',action:'cancel'|'reschedule'|'no_show',slotId:string|null,
    current:{start:number;zone:string;requestId:string},next:number|null,now:number,
    scope:{status:string;missed:number},requestVersion=version){
    const db=env.DB;
    const stale=()=>new HttpError(409,'Запись изменилась. Обновите расписание.');
    const kind=action==='no_show'?(scope.missed===0?'no_show':'manual_review'):next===null?'cancelled':'rescheduled';
    const newStart=action==='no_show'?current.start:next;
    const updated=db.prepare(`UPDATE payment_orders SET consultation_at=?,consultation_timezone=?,meeting_url=NULL,
      consultation_status=?,fulfillment_revision=fulfillment_revision+1,updated_at=?
      WHERE id=? AND fulfillment_revision=? AND consultation_status=?`)
      .bind(newStart===null?null:new Date(newStart).toISOString(),newStart===null?null:current.zone,
        kind==='rescheduled'?'scheduled':kind,now,id,version,scope.status).run();
    if(!updated.meta.changes)throw stale();
    db.prepare(`INSERT INTO consultation_changes(order_id,request_id,version,actor,action,slot_id,booking_request,
        previous_start,next_start,zone,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id,requestId,requestVersion,side,action,slotId,current.requestId,current.start,next,current.zone,now).run();
    db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(),id,actor.startsWith('guest:')?'guest':actor,kind,now).run();
    if(action==='no_show')chatEvent(id,kind,now);
    else chatEvent(id,kind,now,undefined,undefined,changeText(current.start,next,current.zone));
    recordNotice(id,requestId,next!==null,now);
}
