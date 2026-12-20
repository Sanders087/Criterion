import {submitReview} from './order-review';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {getDatabase, inTemporaryDatabase} from '../../db/sqlite.mjs';
import {publishSales} from './admin-settings';
import {ownedDocument, presentPaymentDocument} from './payments';
import {checkVideoHeader} from './order-video-format';
import {startVideo, savePart, publishVideo, readableVideo, videoStream} from './order-video-store';
import {createTestOrder, changeTestOrder} from './test-orders';

type StepResult = {label:string;status:'passed'|'failed'|'skipped';detail:string};

export async function runCheckoutProbe(actorId:string):Promise<StepResult[]> {
  return inTemporaryDatabase(async () => {
    const customer = randomUUID();
    const db = getDatabase();
    for (const [id,email] of [[actorId,'operator@example.test'],[customer,'customer@example.test']]) {
      db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at,email_verified_at) VALUES(?,?,?,?,?,?,?)')
        .bind(id,email,'fixture','fixture','fixture',Date.now(),Date.now()).run();
    }
    // The real request is already authorized. Create its synthetic operator in the probe database too.
    db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'admin')").bind(actorId).run();
    publishSales(actorId,{version:0,videoEnabled:true,consultationEnabled:false,signatureTerms:'Тестовая подпись',
      videoTerms:'Тестовая выдача видео',consultationTerms:''});
    const file = await readFile(join(process.cwd(),'tests','fixtures','circle.webm'));
    let orderId = '', documentId = '';
    const steps:StepResult[] = [];
    async function check(label:string, success:string, work:()=>Promise<void>) {
      if (steps.some(step=>step.status==='failed')) {
        steps.push({label,status:'skipped',detail:'Предыдущий шаг завершился ошибкой.'});
        return;
      }
      try {
        await work();
        steps.push({label,status:'passed',detail:success});
      } catch {
        steps.push({label,status:'failed',detail:'Результат шага не совпал с ожидаемым.'});
      }
    }
    const clientDocument = async () => presentPaymentDocument(await ownedDocument(documentId,customer), customer);
    await check('Создание тестового заказа','У клиента появился закрытый договор с пакетом видеоразбора.',async () => {
      const fixture = createTestOrder(actorId,randomUUID(),'video',customer);
      orderId=fixture.orderId;
      documentId=fixture.documentId;
      const doc=await clientDocument();
      if (!doc.billing?.locked || doc.selectedPackage!=='video' || doc.sections.some(s=>s.content)) throw new Error();
    });
    await check('Тестовая оплата','Клиент подтвердил тестовую оплату, полный текст договора открылся.',async () => {
      changeTestOrder(customer,orderId,'confirm',true);
      submitReview(orderId,customer,{number:1,revision:0,requestId:randomUUID()});
      const doc=await clientDocument();
      if (doc.billing?.locked!==false || !doc.order?.paid || !doc.sections.some(s=>s.content)) throw new Error();
    });
    await check('Выдача видео','Оператор загрузил и опубликовал тестовую запись WebM.',async () => {
      const order=(await clientDocument()).order;
      if (!order || order.videoFileReady) throw new Error();
      checkVideoHeader(file,'video/webm');
      const upload=startVideo(orderId,actorId,order.version,file.length,'video/webm');
      savePart(orderId,actorId,upload,0,file);
      await publishVideo(orderId,actorId,upload);
    });
    await check('Получение видео клиентом','Владелец заказа получил файл, в MP4 есть видео и звук.',async () => {
      if (!(await clientDocument()).order?.videoFileReady) throw new Error();
      const asset=readableVideo(orderId,customer);
      const received=await new Response(videoStream(asset.id,{start:0,end:asset.size-1})).arrayBuffer();
      const mp4=Buffer.from(received);
      if (asset.mime!=='video/mp4'||mp4.length!==asset.size||!mp4.includes('vide')||!mp4.includes('soun')) throw new Error();
    });
    return steps;
  });
}
