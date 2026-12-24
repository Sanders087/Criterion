import {fileExpirySql,videoExpired} from './video-access';
import {completedSql} from './signature-status';
import {getServiceOrder,presentOrder} from './service-orders';
import {env} from '../runtime';
import {HttpError} from './app-error';
import {reviewAccess} from './order-review';
import {nextMessage,unreadSql} from './chat-events';
import {kickChatMail,queueChatMail} from './chat-mail';
import type {ChatItem,ChatPage,Participant} from './chat-types';

export type Upload={name:string;mime:string;bytes:Buffer;digest:string};
const pageSize=30;
function denied(){return new HttpError(404,'Переписка недоступна.');}

export function conversation(id:string,actor:string){
  const review=reviewAccess(id,actor,true);
  if(!review.reviewer_id||review.review_state==='waiting'||review.owner===review.reviewer_id)throw denied();
  const side:Participant=actor===review.owner?'customer':'reviewer';
  return {side,refunded:review.status==='REFUNDED',review,access:review.access};
}

function currentStatus(id:string,scope:ReturnType<typeof conversation>):ChatPage['status'] {
  if(scope.refunded)return 'refunded';
  if(scope.access.review&&scope.review.review_state==='working')return 'working';
  const issued=env.DB.prepare(`SELECT 1 FROM payment_orders p WHERE p.id=? AND ${completedSql}`).bind(id).first();
  if(issued)return 'complete';
  return scope.access.review&&scope.review.review_state==='issued'?'issued':'submitted';
}

type Message = Pick<ChatItem,'seq'|'author'|'kind'|'text'|'at'> & {
  videoId:string|null;durationMs:number|null;expiresAt:number|null;
  issueNumber:number|null; fileId:string|null; name:string|null;size:number|null;digest:string|null;
};
const messages=`SELECT m.seq,m.author,m.kind,m.text,m.created_at AS at,m.issue_number AS issueNumber,
  v.id AS videoId,v.duration_ms AS durationMs,${fileExpirySql('v')} AS expiresAt,
  f.id AS fileId,f.name,f.size,f.digest FROM order_messages m
  LEFT JOIN order_video_uploads v ON v.id=m.video_id AND v.order_id=m.order_id AND v.published_at IS NOT NULL AND v.circle=1
  LEFT JOIN order_chat_files f ON f.order_id=m.order_id AND f.seq=m.seq WHERE m.order_id=?`;
function present(row:Message,access:ReturnType<typeof conversation>['access']):ChatItem{
  const {seq,author,kind,at,text}=row;
  const item:ChatItem={seq,author,kind,at,text};
  // A past external publication may already be replaced or past its cutoff.
  if(kind==='video'&&!row.videoId)item.text='Выдача видеоразбора. Текущий статус указан в заказе.';
  if(access.video&&kind==='video'&&row.videoId&&row.expiresAt!==null){
    if(videoExpired(row.expiresAt)){
      item.videoExpired=true;
      item.text='Срок доступа к видео истёк';
    }else if(row.durationMs)item.video={id:row.videoId,durationMs:row.durationMs,expiresAt:row.expiresAt};
  }
  if(access.review&&kind==='issue'&&row.issueNumber)item.issueNumber=row.issueNumber;
  if(access.review&&row.fileId)item.file={id:row.fileId,name:row.name!,size:row.size!};
  return item;
}

export function readChat(id:string,actor:string,cursor:{before?:number;after?:number;version?:number}):ChatPage {
  const scope=conversation(id,actor);
  const forward=cursor.after!==undefined;
  const sql=forward?'m.seq>? ORDER BY m.seq':'m.seq<? ORDER BY m.seq DESC';
  const rows=env.DB.prepare(messages+' AND '+sql+' LIMIT ?')
    .bind(id,cursor.after??cursor.before??Number.MAX_SAFE_INTEGER,pageSize+1).all().results as Message[];
  const items=rows.slice(0,pageSize).map(row=>present(row,scope.access));
  if(!forward)items.reverse();
  const counts=env.DB.prepare(`SELECT p.fulfillment_revision AS version, coalesce(c.read_through,0) AS readThrough,${unreadSql(scope.side)} AS unread
    FROM payment_orders p LEFT JOIN order_chat_reads c ON c.order_id=p.id AND c.participant=? WHERE p.id=?`)
    .bind(scope.side,id).first<{version:number;readThrough:number;unread:number}>()!;
  const {version,...receipt}=counts;
  const page:ChatPage={items,hasMore:rows.length>pageSize,...receipt,status:currentStatus(id,scope)};
  // Starting a review predates the fulfillment counter. Refresh the order on
  // its chat event as well, even when both participants still see version 0.
  const started=cursor.before===undefined&&items.some(item=>item.kind==='working');
  if(cursor.version!==undefined&&(cursor.version<version||started&&cursor.version===version)){
    page.updatedOrder=presentOrder(getServiceOrder(id,actor,scope.side==='reviewer'),actor);
  }
  return page;
}

export function markRead(id:string,actor:string,seq:number){
  const db=env.DB;
  db.writeTransaction(()=>{
    const {side}=conversation(id,actor);
    if(!db.prepare('SELECT 1 FROM order_messages WHERE order_id=? AND seq=?').bind(id,seq).first())
      throw new HttpError(400,'Неизвестная позиция переписки.');
    db.prepare(`INSERT INTO order_chat_reads(order_id,participant,read_through) VALUES(?,?,?)
      ON CONFLICT(order_id,participant) DO UPDATE SET read_through=max(read_through,excluded.read_through)`)
      .bind(id,side,seq).run();
  });
}

export function postChat(id:string,actor:string,requestId:string,text:string,upload?:Upload) {
  const db=env.DB;
  const result=db.writeTransaction(()=>{
    const {side,access}=conversation(id,actor);
    if(upload&&(side!=='reviewer'||!access.review))throw new HttpError(403,'Вложение недоступно.');
    const saved=db.prepare(messages+' AND m.author=? AND m.request_id=?').bind(id,side,requestId).first<Message>();
    if(saved){
      if(saved.text!==text || saved.digest!==(upload?.digest??null) || saved.name!==(upload?.name??null))
        throw new HttpError(409,'Сообщение с этим номером уже отправлено.');
      return {item:present(saved,access),notify:false};
    }
    const now=Date.now();
    const recent=db.prepare(`SELECT count(*) AS total,sum(kind='file') AS files FROM
      (SELECT created_at,kind FROM order_messages WHERE order_id=? AND author=? ORDER BY seq DESC LIMIT 60)
      WHERE created_at>?`).bind(id,side,now-60000).first<{total:number;files:number}>();
    if(recent && (recent.total>=60 || (upload&&recent.files>=10)))
      throw new HttpError(429,'Слишком много сообщений. Попробуйте через минуту.');
    const seq=nextMessage(id);
    const item:ChatItem={seq,author:side,kind:upload?'file':'text',text,at:now};
    db.prepare('INSERT INTO order_messages(order_id,seq,author,kind,text,created_at,request_id) VALUES(?,?,?,?,?,?,?)')
      .bind(id,seq,side,item.kind,text,now,requestId).run();
    if(upload){
      const fileId=crypto.randomUUID();
      db.prepare('INSERT INTO order_chat_files(id,order_id,seq,name,mime,size,digest,bytes) VALUES(?,?,?,?,?,?,?,?)')
        .bind(fileId,id,seq,upload.name,upload.mime,upload.bytes.length,upload.digest,upload.bytes).run();
      item.file={id:fileId,name:upload.name,size:upload.bytes.length};
    }
    if(side==='customer')queueChatMail(id,seq,now);
    return {item,notify:side==='customer'};
  });
  if(result.notify)kickChatMail();
  return {item:result.item};
}
export function chatFile(id:string,actor:string,fileId:string){
  if(!conversation(id,actor).access.review)throw denied();
  const file=env.DB.prepare('SELECT name,mime,bytes FROM order_chat_files WHERE order_id=? AND id=?')
    .bind(id,fileId).first<{name:string;mime:string;bytes:Uint8Array}>();
  if(!file)throw denied();
  return file;
}
