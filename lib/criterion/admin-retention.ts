import {dirname,join} from 'node:path';
import {z} from 'zod';
import {env} from '../runtime';
import {adminRoles,recordAdminAction} from './admin-access';
import {HttpError} from './app-error';
import {defaultPolicy,migrationBackups} from './retention-policy.mjs';
import {retentionPreview} from './retention-preview.mjs';

const days=z.number().int().min(1).max(36500);
const years=z.number().int().min(1).max(100);
const policy=z.object({
  guestHours:z.number().int().min(1).max(8760),contractYears:years,chatYears:years,videoDays:days,
  attachmentDays:days.nullable(),orderDays:days.nullable(),backupDays:days.nullable(),
}).strict();
export const retentionInput=z.object({
  action:z.enum(['preview','save']),version:z.number().int().nonnegative(),policy,
}).strict();

type Entry={version:number;author:string;at:number|null;policy:z.infer<typeof policy>};
function history(){
  const rows=env.DB.prepare('SELECT version,author,created_at AS at,policy FROM retention_policies ORDER BY version DESC LIMIT 50')
    .all().results as (Omit<Entry,'policy'>&{policy:string})[];
  const items:Entry[]=rows.map(entry=>({...entry,policy:policy.parse(JSON.parse(entry.policy))}));
  if(rows.length<50)items.push({version:0,author:'По умолчанию',at:null,policy:defaultPolicy});
  return items;
}
const conflict=()=>new HttpError(409,'Настройки уже изменились. Загрузите текущую версию и проверьте расчёт.');

export function retentionSettings(actor:string,input?:z.infer<typeof retentionInput>){
  const db=env.DB;
  let versions=history();
  if(input&&input.version!==versions[0].version)throw conflict();
  const asOf=Date.now();
  const selected=input?.policy??versions[0].policy;
  const one=(sql:string,...args:unknown[])=>db.prepare(sql).bind(...args).first();
  const path=process.env.DATABASE_PATH||'work/criterion.sqlite';
  const inventory=migrationBackups(path===':memory:'?null:join(dirname(path),'backups'),selected.backupDays,asOf);
  const rows=[...retentionPreview(one,selected,asOf),inventory.row];
  if(input?.action==='save'){
    versions=db.writeTransaction(()=>{
      if(!adminRoles(actor).admin)throw new HttpError(403,'Для изменения сроков нужны права администратора.');
      const current=history()[0];
      if(input.version!==current.version)throw conflict();
      if(JSON.stringify(current.policy)===JSON.stringify(selected))
        throw new HttpError(400,'Измените хотя бы один срок.');
      db.prepare('INSERT INTO retention_policies(version,author,created_at,policy) VALUES(?,?,?,?)')
        .bind(current.version+1,actor,Date.now(),JSON.stringify(selected)).run();
      recordAdminAction(actor,'retention.publish',String(current.version+1));
      return history();
    });
  }
  return {current:versions[0],history:versions,report:{asOf,rows,backupsAvailable:inventory.backupsAvailable}};
}
