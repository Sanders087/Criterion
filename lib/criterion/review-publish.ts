import {env} from '../runtime';
import {HttpError} from './app-error';
import {prepareIssue,type Confirmation} from './review-approval';
import {hashFile} from './review-issues';
import {chatEvent} from './chat-events';
import {queueIssueMail,kickIssueMail} from './issue-mail';
import {docx} from './export';
import {reviewPdf} from './review-pdf';
import {reviewMark} from './review-mark';
import type {ReviewContent} from './review-editor';

async function render(data:ReviewContent & {isTest:boolean}){
  try{
    const mark=reviewMark(data.isTest);
    const pdf=Buffer.from(await reviewPdf(data,mark));
    const word=Buffer.from(docx({title:data.title,sections:data.sections,facts:{}}));
    if(!pdf.subarray(0,5).equals(Buffer.from('%PDF-'))||!pdf.includes('/Subtype /Image')||
      !/%%EOF\s*$/.test(pdf.subarray(-128).toString('latin1'))||
      word.readUInt32LE(0)!==0x04034b50||word.readUInt32LE(word.length-22)!==0x06054b50||
      !word.includes('word/document.xml')||word.length>5*1024*1024)throw new Error('OUTPUT_INVALID');
    return {word,pdf,wordHash:hashFile(word),pdfHash:hashFile(pdf)};
  }catch(error){
    switch(error instanceof Error&&error.message){
      case 'REVIEW_MARK_INVALID':throw new HttpError(503,'Проверьте настройку PNG с печатью и подписью. Комплект не выдан.');
      case 'REVIEW_PDF_UNSUPPORTED_GLYPH':throw new HttpError(422,'В тексте есть символы, которых нет в шрифте PDF. Проверьте текст.');
      case 'REVIEW_PDF_LIMIT':throw new HttpError(422,'Текст или заголовок слишком длинный для PDF. Проверьте редакцию.');
      default:throw new HttpError(503,'Не удалось подготовить оба файла. Комплект не выдан.');
    }
  }
}

export async function confirmIssue(id:string,actor:string,input:Confirmation,currentActor:()=>Promise<string>){
  const first=prepareIssue(id,actor,input);
  if('approval' in first)return first;
  // Do not hold the SQLite write lock while rendering. Revalidate the session and
  // the single-use preview (including the recipient) before publishing either file.
  const {word,pdf,wordHash,pdfHash}=await render(first.data);
  if(await currentActor()!==actor)throw new HttpError(403,'Доступ изменился.');
  const db=env.DB;
  const result=db.writeTransaction(()=>{
    const checked=prepareIssue(id,actor,input);
    if('approval' in checked)return checked;
    const {number,revision,recipient,title,sections}=checked.data;
    const confirmedAt=Date.now();
    db.prepare(`INSERT INTO review_approvals(order_id,number,revision,reviewer_id,recipient,token,request_id,confirmed_at,body)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(id,number,revision,actor,recipient,input.token,input.requestId,confirmedAt,JSON.stringify({title,sections})).run();
    db.prepare('DELETE FROM review_previews WHERE order_id=?').bind(id).run();
    db.prepare(`INSERT INTO review_issues(order_id,number,docx,pdf,docx_hash,pdf_hash) VALUES(?,?,?,?,?,?)`)
      .bind(id,number,word,pdf,wordHash,pdfHash).run();
    db.prepare("UPDATE order_reviews SET state='issued' WHERE order_id=?").bind(id).run();
    db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1,updated_at=? WHERE id=?')
      .bind(confirmedAt,id).run();
    db.prepare("INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,'review_confirmed',?)")
      .bind(crypto.randomUUID(),id,actor,confirmedAt).run();
    chatEvent(id,'issue',confirmedAt,number);
    queueIssueMail(id,number,confirmedAt);
    return {approval:{number,revision,confirmedAt}};
  });
  if(!first.data.isTest)kickIssueMail();
  return result;
}
