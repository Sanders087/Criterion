import {lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

export const defaultPolicy=Object.freeze({
  guestHours:24,contractYears:3,chatYears:1,videoDays:90,
  attachmentDays:null,orderDays:null,backupDays:null,
});

// Only verified before-migration directory names are in scope. Never open
// a snapshot, descend into links or return filenames. Use file mtime as an estimate.
export function migrationBackups(folder,days,now){
  const empty={key:'backups',total:0,bytes:0,due:null,dueBytes:null,unknown:0};
  const unavailable={backupsAvailable:false,row:empty};
  if(!folder)return unavailable;
  try{
    if(!lstatSync(folder).isDirectory())return unavailable;
    let total=0,bytes=0,due=0,dueBytes=0,unknown=0;
    for(const entry of readdirSync(folder,{withFileTypes:true})){
      if(!/^before-migration-[A-Za-z0-9]{6}$/.test(entry.name))continue;
      if(!entry.isDirectory()){unknown++;continue;}
      const path=join(folder,entry.name);
      const files=readdirSync(path);
      if(files.length!==1||files[0]!=='criterion.sqlite'){unknown++;continue;}
      const info=lstatSync(join(path,'criterion.sqlite'));
      if(!info.isFile()){unknown++;continue;}
      total++;
      bytes+=info.size;
      if(days!==null&&info.mtimeMs<=now-days*86_400_000){due++;dueBytes+=info.size;}
    }
    return {backupsAvailable:true,row:{key:'backups',total,bytes,unknown,
      due:days===null?null:due,dueBytes:days===null?null:dueBytes}};
  }catch{return unavailable;}
}
