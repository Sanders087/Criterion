'use client';
import Link from 'next/link';
import {useRouter} from 'next/navigation';
import { useCallback,useEffect,useEffectEvent,useState,useRef,useSyncExternalStore } from 'react';
import { ArrowUpRight,ArrowRight,ArrowLeft,Plus,FileText,FolderOpen,House,Settings2,MessageSquare,Check,CheckCheck,ChevronRight,Download,X,ShieldCheck,BriefcaseBusiness,Package,KeyRound,Hammer,Shield,Menu,Sparkles,LoaderCircle,Send,History,Pencil,RefreshCw,Trash2,LogOut,Printer,Info,CheckCircle2,ExternalLink,LockKeyhole } from 'lucide-react';
import { KINDS,fields,demoContract,review,snapshot,type Contract,type Kind,type Section,type Materials } from '../lib/criterion/domain';
import { download,downloadBlob } from '../lib/criterion/export';
import {ApiError,asClientError,requestJson,requestResponse,signInPath,type ClientOperation} from '../lib/criterion/client-session';
import {RevisionPreview} from '../components/revision-preview';
import {useVisibleField} from '../components/use-visible-field';
import {CriterionError} from '../components/criterion-error';
import {PackageCheckout,PackagesOverview,OrderResults} from '../components/criterion-packages';
import {OrderChat} from '../components/order-chat';
import {DeliveryCorrection} from '../components/delivery-correction';
import {OrderReview} from '../components/order-review';
import {ServiceAdmin} from '../components/criterion-service-admin';
import {type PackageId,type PackageAvailability,type ServiceOrder} from '../lib/criterion/packages';
import {AuthDialog} from '../components/criterion-auth';
import {Onboarding} from '../components/criterion-onboarding';
import {ContractSections} from '../components/criterion-contract-sections';
import {APP_VERSION} from '../lib/criterion/version';
import {isPublicLandingEntry,useLandingMetrika} from '../hooks/use-landing-metrika';
import {nextGuidance, type PackagePhase} from '../lib/criterion/guidance';
import {ContractProgress} from '../components/criterion-progress';
import CustomerDocuments, {type DocumentSummary} from '../components/customer-documents';
type State={user:{id:string;name:string;email:string}|null;ai:boolean;aiPaused?:boolean;documents:DocumentSummary[];materials:Materials;paymentsReady?:boolean;contractMailReady?:boolean;paymentTestMode?:boolean;packages?:PackageAvailability;orderOperator?:boolean;staffPanel?:boolean};
// The browser and the server can be on different calendar days. Leave the
// server label blank and refresh the device date at its own local midnight.
function watchLocalDay(refresh:()=>void){
 let timer:number;
 function schedule(){
  const midnight=new Date();
  midnight.setHours(24,0,0,0);
  window.clearTimeout(timer);
  timer=window.setTimeout(update,Math.max(1,midnight.getTime()-Date.now()));
 }
 function update(){refresh();schedule();}
 schedule();
 document.addEventListener('visibilitychange',update);
 window.addEventListener('pageshow',update);
 return ()=>{
  window.clearTimeout(timer);
  document.removeEventListener('visibilitychange',update);
  window.removeEventListener('pageshow',update);
 };
}
const today=()=>new Date().toLocaleDateString('ru-RU',{day:'numeric',month:'long'});
function LocalDay(){
 const date=useSyncExternalStore(watchLocalDay,today,()=>'');
 return <span className="top-date">{date}</span>;
}

const stages={interview:'Интервью',ready:'Готов к черновику',review:'На проверке',final:'Итоговая версия'};
const kindIcon:Record<string,typeof FileText>={services:BriefcaseBusiness,sale:Package,lease:KeyRound,work:Hammer,nda:Shield,other:FileText};
function Mark({small=false}:{small?:boolean}){return <svg className={small?'mark small':'mark'} viewBox="0 0 40 40" fill="none" aria-hidden="true"><path d="M28 10a14 14 0 1 0 0 20M11 16h20M11 24h20" stroke="currentColor" strokeWidth="2.3"/></svg>}
function api<T=Contract>(path:string, operation:ClientOperation, method='GET', body?:unknown):Promise<T> {
 function responseMatches(value:unknown) {
   if(operation!=='checkout'&&operation!=='payment_status')return true;
   const result=value as Partial<{document:Contract;paymentUrl:unknown;status:unknown}>|null;
   const next=result?.document;
   const expected=(body as {documentId?:string}|undefined)?.documentId;
   if(!next||next.id!==expected||!next.billing||typeof next.billing.locked!=='boolean'||
      !Array.isArray(next.sections)||!Array.isArray(next.messages)||!Array.isArray(next.issues)||!Array.isArray(next.versions))return false;
   return operation==='checkout' ? (result.paymentUrl===null||typeof result.paymentUrl==='string'&&result.paymentUrl.startsWith('https://'))
     : typeof result.status==='string';
 }
 return requestJson<T>(path,{method,cache:'no-store',headers:body?{'Content-Type':'application/json'}:undefined,
   body:body?JSON.stringify(body):undefined},operation,responseMatches);
}
function actionOperation(action:string):ClientOperation {
 switch(action){case 'resolveRevision':return 'revise';case 'generate':case 'revise':case 'message':case 'review': return action; default: return 'save';}
}
// The tab stores only a checkout timestamp under this document's key while its result is unknown.
function checkoutTime(id:string) {
 try { const value=Number(sessionStorage.getItem('criterion.checkout-pending.'+id)); return Number.isFinite(value)&&value>0 ? value : 0; }
 catch { return 0; }
}
export default function Workspace({initialView='home',guestEntry=false}:{initialView?:'home'|'documents';guestEntry?:boolean}){
 const [state,setState]=useState<State|null>(null),[view,setView]=useState<string>(initialView),[doc,setDoc]=useState<Contract|null>(null),[newKind,setNewKind]=useState<Kind|null>(null),[newTitle,setNewTitle]=useState(''),[newMode,setNewMode]=useState<'form'|'ai'>('form'),[busy,setBusy]=useState(''),[error,setError]=useState<ApiError|null>(null),[toast,setToast]=useState(''),[mobile,setMobile]=useState(false),[tab,setTab]=useState<'review'|'history'|'context'>('review'),[edit,setEdit]=useState(false),[editSections,setEditSections]=useState<Section[]>([]),[formStep,setFormStep]=useState(0),[message,setMessage]=useState(''),[facts,setFacts]=useState<Record<string,string>>({}),[context,setContext]=useState(''),[confirm,setConfirm]=useState<'finalize'|'delete'|{paymentId:string}|null>(null),[previewVersion,setPreviewVersion]=useState<number|null>(null),[saved,setSaved]=useState(true);
 const router=useRouter();
 const interviewField=useVisibleField<HTMLTextAreaElement>();
 const scrollRef=useRef<HTMLDivElement>(null);const initialOpen=useRef(false);const requestActive=useRef(false);
 const demo=doc?.id==='example';
 const locked=Boolean(doc?.billing?.locked),aiExhausted=doc?.billing?.aiRemaining===0;
 const [paymentNotice,setPaymentNotice]=useState('');
 const [pendingId,setPendingId]=useState<string|null>(null);
 const pendingRef=useRef({id:'',since:0});
 const paymentEpoch=useRef(0);
 function markPending(id:string,since:number) {
   pendingRef.current={id,since};setPendingId(id);
   try { sessionStorage.setItem('criterion.checkout-pending.'+id,String(since)); } catch { /* memory remains available */ }
 }
 function clearPending(id:string) {
   if(pendingRef.current.id===id)pendingRef.current={id:'',since:0};
   setPendingId(current=>current===id?null:current);
   try { sessionStorage.removeItem('criterion.checkout-pending.'+id); } catch { /* no storage available */ }
 }
 function applyPaymentCheck(next:Contract,status:string) {
   if(next.billing?.checkRequired || ['INITIALIZING','INIT_OUTCOME_UNKNOWN'].includes(status)) return false;
   const since=pendingRef.current.id===next.id ? pendingRef.current.since : checkoutTime(next.id);
   // A status read can race the original checkout before its order is reserved.
   if(status==='NOT_STARTED' && since && Date.now()-since<30_000) return false;
   clearPending(next.id);return true;
 }
 const [guestId,setGuestId]=useState<string|null>(null);
 const [authRequired,setAuthRequired]=useState(false);
 const [authOpen,setAuthOpen]=useState(false);
 const landingDocument=useRef<boolean|null>(null);
 const [publicReady,setPublicReady]=useState(false);
 const publicGuestDocument=useCallback(()=>{
   return landingDocument.current??=(guestEntry && initialView==='home' && isPublicLandingEntry());
 },[guestEntry,initialView]);
 useLandingMetrika(publicReady);
 const publicLanding=publicReady;
 const [choosingPackageFor,setChoosingPackageFor]=useState<string|null>(null);
 const currentStep=doc?(doc.sections.length?(locked?1:doc.stage==='final'?3:2):0):null;
 const interviewReady=doc?.mode==='ai'&&doc.stage==='ready'&&!doc.sections.length;
 // A recorder loaded into one document cannot observe forms in its replacement.
 function enterPrivateScreen(screen:'auth'|'settings'|'example'|'new',kind?:Kind){
   if(!publicGuestDocument())return false;
   const destination=new URL('/',location.origin);
   destination.searchParams.set('screen',screen);
   if(kind)destination.searchParams.set('kind',kind);
   location.assign(destination.href);
   return true;
 }
 function openAuth(){
   if(enterPrivateScreen('auth'))return;
   setMobile(false);setAuthOpen(true)
 }
 function chooseKind(kind:Kind){
   if(enterPrivateScreen('new',kind))return;
   setError(null);setNewKind(kind);setNewMode(state?.ai?'ai':'form');
 }
 async function load(){const s=await api<State>('/api/workspace','workspace');setState(s);return s}
 const openInitialDocument=useEffectEvent(async (state:State)=>{
  const query=new URLSearchParams(location.search),id=query.get('document');
  if(!id&&!initialOpen.current&&initialView==='home'&&query.has('screen')){
    initialOpen.current=true;
    switch(query.get('screen')){
      case 'auth': setAuthOpen(true);break;
      case 'settings': setView('settings');break;
      case 'example': await openDocument('example');break;
      case 'new': setNewKind(KINDS.find(kind=>kind.id===query.get('kind'))?.id??'other');setNewMode(state.ai?'ai':'form');break;
    }
    return;
  }
  if(!id||initialOpen.current)return;
  initialOpen.current=true;
  const opened=await openDocument(id);
  if(opened&&query.has('payment')&&!opened.billing?.testOrder&&!opened.order?.isTest)await checkPayment(id);
 });
 useEffect(()=>{
   let active=true;
   function refresh(){
     const guest=publicGuestDocument();
     const workspace=guest
       ? requestJson<State>('/api/workspace',{cache:'no-store',credentials:'omit'},'workspace')
       : api<State>('/api/workspace','workspace');
     workspace.then(state=>{
       if(!active)return;
       if(guest&&state.user!==null){location.replace('/?screen=home');return}
       if(initialView==='documents'&&!state.user){location.replace(signInPath('/documents'));return}
       setPublicReady(guest);
       setState(state);return openInitialDocument(state);
     }).catch(cause=>{if(active)setError(asClientError(cause,'workspace'))});
   }
   function restorePage(event:PageTransitionEvent){if(event.persisted&&initialView==='documents')refresh()}
   refresh();
   window.addEventListener('pageshow',restorePage);
   return ()=>{active=false;window.removeEventListener('pageshow',restorePage)};
 },[initialView,publicGuestDocument]);
 useEffect(()=>{if(!toast)return;const t=setTimeout(()=>setToast(''),4500);return()=>clearTimeout(t)},[toast]);
 useEffect(()=>{scrollRef.current?.scrollIntoView({behavior:'smooth',block:'nearest'})},[doc?.messages.length]);
 useEffect(()=>{const onUnload=(e:BeforeUnloadEvent)=>{if(!saved||edit){e.preventDefault();e.returnValue=''}};window.addEventListener('beforeunload',onUnload);return()=>window.removeEventListener('beforeunload',onUnload)},[saved,edit]);
 const restricted=doc?.billing?.state==='refund_pending'||doc?.billing?.state==='refunded';
 const pollingId=!restricted&&doc&&(state?.user||doc.billing?.activePayment)&&!demo&&locked&&doc.sections.length ? doc.id : null;
 const testPayment=Boolean(doc?.billing?.testOrder||doc?.order?.isTest);
 const openPaymentId=doc?.billing?.activePayment?.orderId??(doc?.billing?.testOrder?.status==='NEW'?doc.billing.testOrder.id:null);
 const cancellable=doc?.billing?.activePayment?.canCancel||doc?.billing?.testOrder?.status==='NEW';
 const documentAi=Boolean(state?.ai&&!demo&&!testPayment);
 const pendingRevision=!locked && doc?.stage==='review' ? doc.pendingRevision : undefined;
 const acceptPoll=useEffectEvent((next:Contract,status?:string)=>{
   if(next.id!==doc?.id)return;
   if(status)applyPaymentCheck(next,status);
   if(next.billing?.state==='paid'&&!next.billing.locked){
     clearPending(next.id);sync(next);setPaymentNotice(testPayment?'Тестовая оплата подтверждена. Договор открыт.':'Оплата подтверждена. Договор открыт.');void load().catch(()=>{});return;
   }
   if(doc?.billing?.activePayment&&!next.billing?.activePayment){
     clearPending(next.id);
     if(doc.billing.activePayment.cancelPending&&next.billing?.state==='unpaid'){
       setChoosingPackageFor(next.id);
       setPaymentNotice('Платёж закрыт. Можно выбрать пакет или удалить черновик.');
     }else setPaymentNotice('');
   }
   if(next.billing) setDoc(current=>current?.id===next.id?{...current,billing:next.billing,selectedPackage:next.selectedPackage,order:next.order}:current);
 });
 useEffect(()=>{
  if(!pollingId)return;
  const id=pollingId;let stopped=false,inFlight=false,checks=0;
  async function refresh(){
   if(stopped||inFlight||requestActive.current||document.visibilityState==='hidden')return;
   inFlight=true;const epoch=paymentEpoch.current;
   try{
    // Background reads never replace a newer checkout or an explicit status request.
    if(!testPayment&&++checks%4===0) {
      const result=await api<{document:Contract;status:string}>('/api/payments/status','payment_status','POST',{documentId:id});
      if(!stopped && !requestActive.current && paymentEpoch.current===epoch)acceptPoll(result.document,result.status);
    } else {
      const next=await api('/api/documents/'+id,'open');
      if(!stopped && !requestActive.current && paymentEpoch.current===epoch)acceptPoll(next);
    }
   }catch{/* Preserve the last known state; the next poll or the manual check can retry. */}
   finally{inFlight=false}
  }
  const timer=setInterval(refresh,4000);
  function restoreCheckout(event:PageTransitionEvent){if(event.persisted)void refresh()}
  window.addEventListener('pageshow',restoreCheckout);
  window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
  return()=>{stopped=true;clearInterval(timer);window.removeEventListener('pageshow',restoreCheckout);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh)};
 },[pollingId,testPayment]);
 function sync(next:Contract){setDoc(next);setFacts(next.facts);setContext(next.context);setSaved(true);setPreviewVersion(null);if(next.id!=='example'){
   const review=location.hash==='#review'&&new URLSearchParams(location.search).get('document')===next.id&&(next.order?.review?.status==='waiting'||next.order?.review?.changesRequested);
   history.replaceState(null,'','/?document='+encodeURIComponent(next.id)+(review?'#review':''));
  }
 }
 async function run(label:string,fn:()=>Promise<void>){if(requestActive.current)return;requestActive.current=true;setToast('');setBusy(label);setError(null);try{await fn();setAuthRequired(false)}catch(e){setAuthRequired(e instanceof ApiError&&e.status===401);setError(asClientError(e,'ui'))}finally{requestActive.current=false;setBusy('')}}
 async function saveForm(){if(!doc)return;if(demo){sync({...doc,facts,context});return}const next=await api(`/api/documents/${doc.id}`,'save','PATCH',{action:'save',revision:doc.revision,facts,context});sync(next)}
 async function navigate(next:string){
  if(next==='settings'&&enterPrivateScreen('settings'))return;
  await run('Сохраняем',async()=>{
   if(!saved&&doc&&['interview','ready'].includes(doc.stage))await saveForm();
   if(edit)throw new ApiError(0,'Сохраните правки договора или нажмите «Отменить» перед переходом.','UNSAVED_CHANGES','save');
   if(next==='documents'||next==='home'){
    const path=next==='documents'?'/documents':'/';
    if(location.pathname===path&&!location.search&&view===next){setMobile(false);window.scrollTo(0,0);return}
    const from=document.referrer?new URL(document.referrer):null;
    if(next==='documents'&&view==='document'&&history.length>1&&from?.origin===location.origin&&from.pathname==='/documents'){history.back();return}
    location.assign(path);return;
   }
   setView(next);setDoc(null);setPaymentNotice('');setMobile(false);setConfirm(null);
   history.replaceState(null,'','/');window.scrollTo(0,0);await load();
  })
 }
 function navigateLink(event:React.MouseEvent<HTMLAnchorElement>,next:'home'|'documents'){
  if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  event.preventDefault();void navigate(next);
 }
 async function openDocument(id:string){
  if(id==='example'&&enterPrivateScreen('example'))return;
  setChoosingPackageFor(null);setPaymentNotice('');
  const result:{document?:Contract&{guest?:boolean}}={};
  await run('Открываем документ',async()=>{
   const next:Contract&{guest?:boolean}=id==='example'?demoContract():await api(`/api/documents/${id}`,'open').catch((error:unknown)=>{
    if(error instanceof ApiError&&error.status===401&&new URLSearchParams(location.search).has('payment')){
     location.replace(signInPath(location.pathname+location.search));
    }
    throw error;
   });
   setGuestId(next.guest?id:null);
   const since=checkoutTime(id);
   if(since&&next.billing?.locked&&!next.billing.testOrder)markPending(id,since);else clearPending(id);
   sync(next);setView('document');setMobile(false);setEdit(false);setFormStep(0);setTab('review');
   result.document=next;
  });
  return result.document;
 }
 async function create(){
  if(!newKind)return;
  await run('Создаём документ',async()=>{
   if(edit)throw new ApiError(0,'Сохраните правки текущего договора.','UNSAVED_CHANGES','save');
   if(!saved&&doc&&['interview','ready'].includes(doc.stage))await saveForm();
   const d=await requestJson<Contract&{guest?:boolean}>('/api/documents',{
    method:'POST',headers:{'Content-Type':'application/json',...(!state?.user?{'X-Criterion-Guest':'1'}:{})},
    body:JSON.stringify({kind:newKind,mode:newMode,title:newTitle||undefined})
   },'create');
   setGuestId(d.guest?d.id:null);
   if(view==='documents'){router.push('/?document='+encodeURIComponent(d.id));return}
   sync(d);setNewKind(null);setNewTitle('');setView('document');setFormStep(0);await load();
  })
 }
 async function action(name:string,extra:Record<string,unknown>={}){if(!doc)return;
  if(pendingRevision && !['resolveRevision','delete'].includes(name))return;
  if(name==='resolveRevision' && (!pendingRevision||extra.previewId!==pendingRevision.id))return;
  if(name==='edit'&&editSections.some(section=>!section.title.trim())){setError(new ApiError(400,'Укажите название каждого раздела.'));return;}await run(name==='generate'?'Составляем и проверяем договор':name==='revise'?'Готовим предпросмотр':name==='message'?'Criterion отвечает':'Сохраняем изменения',async()=>{
  let d:Contract;
  if(demo){d=structuredClone(doc);if(name==='edit'){d.sections=extra.sections as Section[];d.issues=review(d);d.versions.push(snapshot(d,'Ручные правки'))}if(name==='review')d.issues=review(d);if(name==='finalize'){d.stage='final';d.versions.push(snapshot(d,'Итоговая версия'))}if(name==='reopen')d.stage='review';if(name==='restore'){const v=d.versions.find(v=>v.number===extra.version)!;d.sections=v.sections;d.issues=review(d);d.stage='review';d.versions.push(snapshot(d,'Восстановленная версия'))}if(name==='delete'){setDoc(null);setView('home');setConfirm(null);return}d.revision++;}
  else{d=await api(`/api/documents/${doc.id}`,actionOperation(name),'PATCH',{action:name,revision:doc.revision,...(['generate','save'].includes(name)?{facts,context}:{}),...extra});if(name==='delete'){clearPending(doc.id);location.replace(guestId===doc.id?'/':'/documents');return}}
  sync(d);setMessage('');setConfirm(null);setEdit(false);
  if(d.order?.review?.changesRequested&&d.versions.length>doc.versions.length){
    setToast('Изменения сохранены. Проверьте и отправьте версию Андрею.');
    requestAnimationFrame(()=>document.getElementById('review')?.scrollIntoView({block:'start'}));
  }
  else if(name==='revise')setToast('');
  else if(name==='resolveRevision')setToast(Array.isArray(extra.acceptedIds)&&extra.acceptedIds.length?'Выбранные правки сохранены':'Все правки отклонены. Договор остался без изменений.');
  else if(name!=='message')setToast(demo?'Изменения в примере действуют до закрытия страницы':'Изменения сохранены');
  await load();
 })}
 const currentSections=previewVersion?doc?.versions.find(v=>v.number===previewVersion)?.sections:doc?.sections;
 const docDirty=!saved||edit||previewVersion!==null;
 async function checkPayment(id=doc?.id){
  if(!id||id==='example'||(id===doc?.id&&testPayment))return;
  paymentEpoch.current++;
  await run('Проверяем оплату',async()=>{
   const {document:next,status}=await api<{document:Contract;status:string}>('/api/payments/status','payment_status','POST',{documentId:id});
   const resolved=applyPaymentCheck(next,status);
   sync(next);
   if(next.billing?.state==='paid')setPaymentNotice('Оплата подтверждена. Договор открыт.');
   else if(doc?.id===id&&doc.billing?.activePayment?.cancelPending&&!next.billing?.activePayment&&next.billing?.state==='unpaid'){
     setChoosingPackageFor(id);setPaymentNotice('Платёж закрыт. Можно выбрать пакет или удалить черновик.');
   }
   else if(!resolved)setPaymentNotice('');
   else if(status==='REFUNDED')setPaymentNotice('Оплата возвращена.');
   else if(status==='NOT_STARTED')setPaymentNotice('Оплата ещё не начата.');
   else if(['REJECTED','CANCELED','DEADLINE_EXPIRED','INIT_FAILED','REVERSED'].includes(status))setPaymentNotice('Прежний платёж закрыт. Можно оплатить выбранный пакет.');
   else setPaymentNotice('Банк ещё не подтвердил оплату.');
   await load();
  });
 }
 async function pay(receiptEmail:string,packageId:PackageId,existingOrderId?:string){
  if(!doc||testPayment||requestActive.current||doc.billing?.checkRequired||pendingId===doc.id)return;
  const activePayment=doc.billing?.activePayment;
  if(activePayment&&activePayment.packageId!==packageId)return;
  const id=doc.id;paymentEpoch.current++;markPending(id,Date.now());
  await run('Открываем страницу Т-Банка',async()=>{
   let result:{document:Contract;paymentUrl:string|null};
   try { result=await api('/api/payments/checkout','checkout','POST',{documentId:id,revision:doc.revision,receiptEmail,packageId,existingOrderId,offerKey:state?.packages?.[packageId].offerKey}); }
   catch(cause) {
    if(cause instanceof ApiError && cause.status>=400 && cause.status<500 && cause.code!=='PAYMENT_CHECK_REQUIRED') { clearPending(id); if(cause.status===409){await load();sync(await api(`/api/documents/${id}`,'open'));} }
    throw cause;
   }
   clearPending(id);sync(result.document);
   if(result.paymentUrl){window.location.assign(result.paymentUrl);}
   else if(result.document.billing?.state==='paid')setPaymentNotice('Оплата подтверждена. Договор открыт.');
  });
 }
 async function selectPackage(packageId:PackageId) {
  if (!doc || requestActive.current) return false;
  let selected=false;
  paymentEpoch.current++;
  await run('Сохраняем пакет',async()=>{
   try { sync(await api('/api/payments/package','save','POST',{documentId:doc.id,packageId,acknowledge:true,offerKey:testPayment?undefined:state?.packages?.[packageId].offerKey})); }
   catch (cause) {
    if(cause instanceof ApiError && cause.status===409){
     const [current]=await Promise.all([api(`/api/documents/${doc.id}`,'open'),load()]);
     sync(current);
     if(current.billing?.state==='paid'){
      setPaymentNotice(testPayment?'Тестовая оплата подтверждена. Договор открыт.':'Оплата подтверждена. Договор открыт.');
      return;
     }
    }
    throw cause;
   }
   setPaymentNotice('');
   selected=true;
  });
  return selected;
 }
 async function cancelPayment(changePackage:boolean){
  const active=doc?.billing?.activePayment;
  if(!doc||testPayment||requestActive.current||!active?.orderId||!active.canCancel)return;
  const documentId=doc.id,orderId=active.orderId;
  paymentEpoch.current++;
  await run('Отменяем оплату',async()=>{
   setPaymentNotice('');
   let next:Contract;
   try{
    const response=await api<{document:Contract;status:string}>('/api/payments/cancel','payment_status','POST',{documentId,orderId});
    next=response.document;
   }catch(cause){
    // The server may already have closed this payment or received a confirmation.
    const current=await api('/api/documents/'+documentId,'open').catch(()=>undefined);
    if(!current)throw cause;
    if(current.billing?.activePayment||current.billing?.state!=='paid'&&current.billing?.state!=='unpaid'){
      sync(current);throw cause;
    }
    next=current;
   }
   sync(next);
   if(!next.billing?.checkRequired)clearPending(documentId);
   if(next.billing?.state==='paid'){
    setPaymentNotice('Оплата уже прошла. Открыли оплаченный пакет.');
    await load();return;
   }
   if(next.billing?.state!=='unpaid'||next.billing.activePayment)return;
   setChoosingPackageFor(changePackage?documentId:null);
   setPaymentNotice(changePackage?'Прежний платёж закрыт. Выберите пакет.':'Оплата отменена. Договор сохранён, его можно удалить или оплатить позже.');
  });
 }
 async function simulateTestPayment(action:'confirm'|'cancel',chooseAgain=false){
  const test=doc?.billing?.testOrder;
  if(!doc||!test||test.status!=='NEW'||requestActive.current)return;
  const path='/api/documents/'+encodeURIComponent(doc.id);
  paymentEpoch.current++;
  await run('Обновляем тестовый заказ',async()=>{
   try {
    await api('/api/payments/test/'+encodeURIComponent(test.id),'save','POST',{action});
   } catch(cause) {
    // A concurrent administrator action or a lost response may have changed this order.
    const current=await api(path,'open').catch(()=>undefined);
    if(current)sync(current);
    throw cause;
   }
   sync(await api(path,'open'));setChoosingPackageFor(chooseAgain?doc.id:null);
   setPaymentNotice(action==='confirm'?'Тестовая оплата подтверждена. Договор открыт.':'Тестовая оплата отменена.');
   await load();
  });
 }
 async function submitReview(number:number,requestId:string){
  const order=doc?.order;
  if(!doc||!order?.paid||!order.review||docDirty||pendingRevision||order.access?.pending)return;
  const previous=order.review;
  const replacing=previous.status!=='waiting';
  if(replacing&&previous.status!=='submitted'&&!previous.changesRequested)return;
  await run('Передаём договор Андрею',async()=>{
   try {
    const {review,bookingEnabled,bookingPending}=await api<{review:NonNullable<ServiceOrder['review']>;bookingEnabled?:boolean;bookingPending?:boolean}>(
     '/api/service-orders/'+encodeURIComponent(order.id)+'/review','save','POST',
     {number,revision:doc.revision,requestId,...(replacing?{expectedHandoff:previous.handoff}:{}),...(previous.changesRequested?{respondToChanges:true}:{})}
    );
    if(!review||review.status==='waiting'||review.number!==number||review.changesRequested)
     throw new ApiError(409,'Обновите статус заказа и проверьте отправленную версию.');
    setDoc(current=>current?.order?.id===order.id&&current.order.version===order.version&&current.order.review?.handoff===previous.handoff
     ?{...current,order:{...current.order,review,bookingEnabled,bookingPending}}:current);
    if(replacing){
      setToast('Версия '+number+' отправлена Андрею');
      const fresh=await api<{order?:ServiceOrder}>('/api/documents/'+encodeURIComponent(doc.id)+'?access=1','open').catch(()=>undefined);
      if(fresh?.order)receiveOrder(fresh.order);
    }
   } catch(cause) {
    // Another tab may have sent a different version, changed the text or received a refund.
    if(cause instanceof ApiError&&[403,404,409].includes(cause.status)){
     const current=await api('/api/documents/'+encodeURIComponent(doc.id),'open').catch(()=>undefined);
     if(current){
      sync(current);
      if(current.order?.id===order.id&&current.order.review?.number===number&&!current.order.review.changesRequested&&
         (!replacing||(current.order.review.handoff??0)>(previous.handoff??0)))return;
     }
    }
    throw cause;
   }
  });
 }
 // Revocation also affects a tab left open before a refund. Drop stale
 // results immediately and refetch document text only when access returns.
 function receiveOrder(updated:ServiceOrder){
  if(!doc?.order||updated.id!==doc.order.id||updated.version<doc.order.version)return;
  // Handoff and starting the review update the review state independently of
  // the fulfillment version. Accept forward transitions from another tab.
  if(updated.version===doc.order.version){
   setDoc(current=>{
    const order=current?.order;
    if(!order||order.id!==updated.id||order.version!==updated.version||!updated.review)return current;
    const before=order.review?.status,after=updated.review.status;
    return (before==='waiting'&&after!=='waiting')||(before==='submitted'&&after==='working')
      ?{...current,order:updated}:current;
   });
   return;
  }
  const revoked=updated.paymentStatus==='REFUNDED'||updated.access?.pending||
    (updated.paymentStatus==='PARTIAL_REFUNDED'&&updated.access?.contract===false);
  if(revoked){
   setEdit(false);setEditSections([]);setPreviewVersion(null);setFacts({});setContext('');setSaved(true);setPaymentNotice('');
   setDoc(current=>current?.order?.id!==updated.id?current:{...current,order:updated,
     pendingRevision:undefined,sections:[],issues:[],versions:[],messages:[],facts:{},context:'',materialsSnapshot:undefined,
     billing:{state:updated.access?.pending?'refund_pending':'refunded',aiRemaining:0,locked:true,price:updated.snapshot.amount}});
  }else if(!restricted){
   setDoc(current=>current?.order?.id===updated.id&&current.order.version<updated.version?{...current,order:updated}:current);
  }
  if(restricted||revoked)void api('/api/documents/'+encodeURIComponent(doc.id),'open').then(fresh=>{
   setDoc(current=>current?.order?.id===updated.id&&current.order.version<=updated.version&&fresh.order?.version===updated.version?fresh:current);
  }).catch(()=>{ /* The next access poll can retry. */ });
 }
 const accessUpdate=useEffectEvent(receiveOrder);
 const monitorId=doc?.order&&(doc.order.paid||doc.order.paymentStatus==='REFUNDED')&&!demo?doc.id:null;
 useEffect(()=>{
  if(!monitorId)return;
  let disposed=false,running=false;
  async function check(){
   if(document.hidden||running||disposed)return;
   running=true;
   try{
    const {order}=await api<{order?:ServiceOrder}>('/api/documents/'+encodeURIComponent(monitorId!)+'?access=1','open');
    if(!disposed&&order)accessUpdate(order);
   }catch{ /* The server rechecks rights on every read and write. */ }
   finally{running=false;}
  }
  const timer=setInterval(check,30000);
  document.addEventListener('visibilitychange',check);
  window.addEventListener('focus',check);
  return ()=>{disposed=true;clearInterval(timer);document.removeEventListener('visibilitychange',check);window.removeEventListener('focus',check)};
 },[monitorId]);
 async function refreshOrder(){
  if(!doc?.order)return;
  await run('Обновляем заказ',async()=>{
   const next=await api('/api/documents/'+doc.id,'open');
   if(next.billing?.locked||restricted){setEdit(false);setEditSections([]);sync(next);return}
   setDoc(current=>current?.id===next.id?{...current,order:next.order,billing:next.billing}:current);
  });
 }
 async function acceptConsultation(){
  const order=doc?.order;
  if(!order)return;
  await run('Подтверждаем время',async()=>{
   const updated=await api<ServiceOrder>('/api/service-orders/'+order.id,'save','PATCH',{action:'accept',version:order.version});
   setDoc(current=>current?.order?.id===updated.id?{...current,order:updated}:current);
  });
 }
 async function exportDoc(format:'docx'|'txt'){if(!doc||locked)return;if(demo){download(doc,format);return}await run('Готовим файл',async()=>{const response=await requestResponse(`/api/documents/${doc.id}/export?format=${format}`,{cache:'no-store'},'export');let blob:Blob;try{blob=await response.blob()}catch{throw new ApiError(response.status,'Не удалось получить файл целиком. Повторите выгрузку.','CLIENT_RESPONSE_INVALID','export',response.headers.get('X-Request-ID'))}downloadBlob(blob,`${doc.title}.${format}`)})}
 const packagePhase:PackagePhase=doc && choosingPackageFor===doc.id ? 'choose' : doc?.selectedPackage ? 'confirm' : 'conditions';
 const guideStep=nextGuidance({
   choosingKind:Boolean(newKind),view,doc,editing:edit,previewing:previewVersion!==null,
   formStep,packagePhase,paymentPending:Boolean(doc && pendingId===doc.id),userSignedIn:Boolean(state?.user),
 });
 // Keep each failure next to the action that can be retried, including inside dialogs.
 const errorBox=<CriterionError error={error} onDismiss={()=>setError(null)} reveal/>;
 const errorPlace=newKind||confirm?'dialog':
   pendingRevision&&error?.operation==='revise'?'revision':
   view==='document'&&doc&&!restricted&&!doc.sections.length&&doc.mode==='ai'&&
     (error?.operation==='message'||error?.operation==='generate')?'interview':
   view==='document'&&doc&&!restricted&&doc.sections.length&&locked?'checkout':'page';
 function closeCreation(){if(!busy){setError(null);setNewKind(null)}}
 const accountId=view!=='home'?state?.user?.id:undefined;
 return <div className={publicLanding?"shell":"shell ym-hide-content"}>
 <aside className={`sidebar ${mobile?'show':''}`}>
  <button className="brand" onClick={()=>navigate('home')}><Mark/><span>criterion<span className="brand-dot">.</span></span></button>
  <div className="workspace-label"><span>ЛИЧНОЕ ПРОСТРАНСТВО</span><span className="tiny-pill">v{APP_VERSION}</span></div>
  <button data-guide="new-contract" className="button primary newdoc" onClick={()=>chooseKind('other')}><Plus size={18}/>Новый договор</button>
  <nav>{state?.staffPanel&&<a href="/admin" className="button secondary" target="_blank" rel="noopener noreferrer"><ShieldCheck size={18}/>Панель управления</a>}{state?.orderOperator&&<button className={view==='orders'?'selected':''} onClick={()=>navigate('orders')}><BriefcaseBusiness size={18}/>Заказы</button>}
   <Link prefetch={false} className={'workspace-nav-link'+(view==='documents'?' selected':'')} aria-current={view==='documents'?'page':undefined} href="/documents" onClick={event=>navigateLink(event,'documents')}><FolderOpen size={18}/>Мои документы{state?.user&&<span className="nav-count">{state.documents.length}</span>}</Link>
   <Link prefetch={false} className={'workspace-nav-link'+(view==='home'?' selected':'')} aria-current={view==='home'?'page':undefined} href="/" onClick={event=>navigateLink(event,'home')}><House size={18}/>Главная</Link>
   <button className={view==='settings'?'selected':''} onClick={()=>navigate('settings')}><Settings2 size={18}/>Аккаунт</button>
  </nav>
  <div className="sidebar-caption">РАБОЧИЙ ПРОЦЕСС</div>
  <ContractProgress current={currentStep}/>
  <div className="sidebar-bottom"><div className="private-note"><LockKeyhole size={16}/><span>Ваше приватное<br/>рабочее пространство</span></div><div className="profile">{state?.user?<button className="account-entry" onClick={()=>navigate('settings')} aria-label="Открыть настройки аккаунта"><div className="avatar">{state.user.name.slice(0,1).toUpperCase()}</div><span><strong>Личный кабинет</strong><small>{state.user.email}</small></span><ChevronRight size={17}/></button>:<button className="button secondary account-signin" onClick={openAuth}><KeyRound size={17}/>Вход / Регистрация<ArrowRight size={16}/></button>}</div></div>
 </aside>
 {mobile&&<button className="backdrop" aria-label="Закрыть меню" onClick={()=>setMobile(false)}/>}
 <main className={accountId?'workspace-has-id':undefined}>
  <header className="topbar"><button className="icon-button mobile-menu" aria-label="Открыть меню" onClick={()=>setMobile(true)}><Menu size={22}/></button><nav className="breadcrumbs" aria-label="Навигация по страницам">{view==='document'&&<><Link href="/documents" onClick={event=>navigateLink(event,'documents')}>Мои документы</Link><ChevronRight size={14}/></>}<span aria-current="page">{view==='document'?'Договор':view==='settings'?'Аккаунт':view==='orders'?'Заказы':view==='documents'?'Мои документы':'Главная'}</span></nav><div className="topbar-right">{!state?.user&&<button className="button secondary topbar-signin" onClick={openAuth}>Вход / Регистрация</button>}<span className="live-dot"/>{state?.ai?'ИИ подключён':'Режим конструктора'}<span className="top-divider"/><LocalDay/></div></header>
 <Onboarding ready={Boolean(state)} welcomeAllowed={view==='home'||view==='documents'} paused={Boolean(busy||error||authRequired||authOpen||confirm||mobile||pendingRevision)} step={guideStep}/>
  {errorPlace==='page'&&errorBox}
  {authRequired&&<div className="session-notice" role="status"><p>Войдите в новой вкладке, затем вернитесь сюда и повторите действие. Несохранённые правки остаются в этой вкладке.</p><a className="button secondary" href={signInPath(doc&&!demo?`/?document=${doc.id}`:'/documents')} target="_blank" rel="noopener noreferrer">Войти в аккаунт<ExternalLink size={16}/></a></div>}
  {!state&&!error&&<div className="loading"><LoaderCircle className="spin"/>Открываем пространство…</div>}
  {view==='orders'&&state?.orderOperator&&<ServiceAdmin/>}
  {view==='documents'&&state?.user&&<CustomerDocuments documents={state.documents} onCreate={()=>chooseKind('other')}/>}
  {view==='home'&&<div className="page dashboard">
   <div className="eyebrow">МЕНЬШЕ ФОРМАЛЬНОСТЕЙ. БОЛЬШЕ ЯСНОСТИ.</div>
   <div className="page-heading"><h1>Ваши договорённости.<br/><em>Всё на своих местах.</em></h1><p>От первых условий до готового документа.<br/>Один понятный процесс — под вашим контролем.</p></div>
   <section className="hero-card"><div className="hero-copy"><div className="tag"><span/>CRITERION · СОЗДАНИЕ ДОГОВОРОВ</div><h2>Начните с того,<br/>о чём договорились.</h2><p>Соберите условия, проверьте детали<br/>и сохраните договор в удобном формате.</p><div className="hero-actions"><button data-guide="new-contract" className="button dark" onClick={()=>chooseKind('other')}>Создать договор<ArrowUpRight size={18}/></button><button className="text-button" onClick={()=>openDocument('example')}>Посмотреть пример<ArrowRight size={16}/></button></div></div><div className="hero-art" aria-hidden="true"><div className="art-orbit orbit-a"/><div className="art-orbit orbit-b"/><div className="paper-back"/><div className="art-paper"><div className="paper-top"><Mark small/><span>CRITERION</span></div><div className="paper-title">Договор<br/>оказания услуг</div><div className="paper-sub">Условия, в которых всё понятно.</div><div className="paper-lines"><i/><i/><i/><i/><i/><i/><i/></div><div className="paper-sign"><svg viewBox="0 0 100 30"><path d="M5 23Q36-7 28 20T50 5Q45 24 69 15L90 17" fill="none" stroke="currentColor" strokeWidth="1.7"/></svg><span>Подпись</span></div></div><div className="art-note"><CheckCircle2 size={17}/><span>Каждая деталь на месте</span></div><div className="art-spark">✳</div></div></section>
   <section className="legal-expertise" aria-labelledby="expertise-title">
    <div className="expertise-copy"><span className="eyebrow">ЮРИДИЧЕСКАЯ ЭКСПЕРТИЗА В ОСНОВЕ</span><h2 id="expertise-title">Создано юристами.<br/>Продумано для ваших договоров.</h2><p>В основе Criterion — опыт юридической практики Андрея Витько с 2019 года: сопровождение бизнеса, IT-проектов и защита интеллектуальных прав. Этот опыт помогает выстроить работу с договором вокруг того, что важно в сделке: обязательств сторон, сроков, оплаты и ответственности.</p><a className="expertise-link" href="https://andreyvitko.com/" target="_blank" rel="noopener noreferrer">Об образовании и практике Андрея<ArrowUpRight size={17}/></a></div>
    <div className="expertise-credentials"><h3>Андрей Витько</h3><p>Юрист · бизнес, IT и интеллектуальные права</p><dl><div><dt>МГУ · 2013</dt><dd>Юридический факультет</dd></div><div><dt>Hofstra University · 2016</dt><dd>Juris Doctor — профессиональная степень в области права, США</dd></div><div><dt>Юридическая практика с 2019 года</dt><dd>Собственная практика и сопровождение юридических проектов</dd></div></dl></div>
   </section>
   <section className="criterion-benefits" aria-labelledby="benefits-title"><div className="benefits-heading"><span className="eyebrow">ОТ ДИАЛОГА К ДОКУМЕНТУ</span><h2 id="benefits-title">Почему Criterion, а не просто чат?</h2><p>Вы описываете свою договорённость обычными словами. Criterion помогает уточнить условия, подготовить связный текст и проверить детали перед согласованием.</p></div><div className="benefits-grid"><article><MessageSquare size={20}/><h3>Вопросы по делу</h3><p>Кто и что должен сделать, в какой срок и за какую сумму? Сервис последовательно уточняет условия вашей сделки. Вам достаточно отвечать на вопросы.</p></article><article><CheckCheck size={20}/><h3>Договор под ваши условия</h3><p>Ответы становятся основой текста: предмет, обязанности, расчёты и ответственность сторон. Проверка помогает заметить пробелы и противоречия до согласования.</p></article><article><History size={20}/><h3>Правки и готовый файл</h3><p>Уточняйте формулировки, сравнивайте версии и сохраняйте договор в Word. От первого ответа до документа для согласования — в одном месте.</p></article></div></section>
   <PackagesOverview availability={state?.packages} onStart={()=>chooseKind('other')}/>
   <section className="types-section"><div className="section-heading"><h2>Что оформляем?</h2><span>Выберите подходящий тип договора</span></div><div className="type-grid">{KINDS.slice(0,5).map(k=>{const Icon=kindIcon[k.id];return <button key={k.id} onClick={()=>chooseKind(k.id)} className="type-card"><Icon size={21}/><span>{k.short}</span><ArrowUpRight size={15}/></button>})}</div></section>
   <div className="bottom-line"><Mark small/><span>Ясные условия — основа хороших отношений.</span><span>Criterion {APP_VERSION}</span></div>
  </div>}
  {view==='document'&&doc&&<div className="document-workspace">
   <div className="document-top"><div><button className="back-link" onClick={()=>navigate(state?.user?'documents':'home')}><ArrowLeft size={15}/>К документам</button><h1>{doc.title}</h1><div className="document-meta"><span className={`status ${doc.stage}`}>{doc.billing?.state==='refund_pending'?'Сверка возврата':restricted?'Доступ к договору закрыт':locked?'Предпросмотр':doc.order?.paid&&doc.order.review?.status==='waiting'?'Выберите версию':stages[doc.stage]}</span><span>{demo?'Пример · вымышленные данные':saved?<><CheckCheck size={14}/>{guestId===doc.id&&!doc.order?.paid?'Гостевой черновик · 24 часа':'Сохранено'}</>:'Есть несохранённые изменения'}</span>{doc.versions.length>0&&<span>Версия {doc.versions.at(-1)?.number}</span>}</div></div><div className="doc-actions">{doc.sections.length>0&&!locked&&<><button data-guide="download-document" className="button secondary" onClick={()=>exportDoc('docx')} disabled={!!busy||docDirty}><Download size={16}/>Word</button><button className="icon-button bordered" aria-label="Печать или сохранить в PDF" title="Печать / PDF" onClick={()=>window.print()} disabled={docDirty}><Printer size={18}/></button></>}<button className="icon-button bordered" aria-label="Удалить документ" onClick={()=>{setError(null);setConfirm(openPaymentId?{paymentId:openPaymentId}:'delete')}} disabled={!!busy}><Trash2 size={17}/></button></div></div>
   <div className="steps">{[['01','Условия'],['02','Черновик'],['03','Проверка'],['04','Документ']].map(([n,t],i)=>{const current=currentStep??0;return <div key={n} className={i===current?'current':i<current?'complete':''}><span>{i<current?<Check size={14}/>:n}</span>{t}{i<3&&<div/>}</div>})}</div>
   {pendingRevision&&<RevisionPreview key={doc.id+':'+pendingRevision.id} documentId={doc.id}
    preview={pendingRevision} sections={doc.sections} busy={!!busy}
    error={error?.operation==='revise'?error:null}
    onConfirm={acceptedIds=>action('resolveRevision',{previewId:pendingRevision.id,acceptedIds})}/>}
   {paymentNotice&&<div className="info-strip" role="status"><Info size={16}/>{paymentNotice}</div>}
   {guestId===doc.id&&!state?.user&&!demo&&!testPayment&&!restricted&&
     (doc.billing?.activePayment||(doc.billing?.state==='paid'&&doc.order?.paid&&!doc.order.access?.pending))&&
     <DeliveryCorrection key={'delivery-'+(doc.billing.activePayment?.orderId??doc.order?.id??doc.id)} documentId={doc.id} orderId={doc.billing.activePayment?.orderId??doc.order?.id} held={doc.billing?.deliveryHeld} busy={!!busy}/>}

   {restricted&&<div className="info-strip" role="status"><Info size={16}/>{doc.billing?.state==='refund_pending'?
    'Уточняем состав услуг после частичного возврата. Платные результаты временно недоступны. История заказа сохранена.':
    doc.order?.paid?'После частичного возврата доступ к исходному договору закрыт. Остальные оплаченные услуги доступны ниже.':
    'Оплата возвращена. Доступ к платным результатам закрыт. История заказа сохранена.'}</div>}
   {doc.order&&doc.order.paid&&!doc.order.access?.pending&&<OrderResults order={doc.order} busy={!!busy} onAccept={acceptConsultation} onRefresh={refreshOrder}>
    <OrderReview key={doc.order.id} doc={doc} order={doc.order} busy={!!busy} onSubmit={submitReview}
     blocked={pendingRevision?'Сначала примите или отклоните правки ИИ.':
      edit||!saved?'Сохраните изменения или отмените редактирование перед отправкой.':
      previewVersion!==null?'Закройте просмотр истории и выберите версию здесь.':undefined}/>
    {doc.order.review?.number&&<a className="text-button" href="#order-chat">К чату с Андреем</a>}
   </OrderResults>}
   {doc.order && <OrderChat order={doc.order} onOrder={receiveOrder}/>}
   {demo&&<div className="info-strip"><Info size={16}/>Демонстрационный договор: все стороны и реквизиты вымышлены. Можно редактировать и скачивать. Изменения действуют только до закрытия страницы.</div>}
   {restricted?null:!doc.sections.length?<div className="interview-layout"><section className="interview-panel"><div className="panel-heading"><div><div className="eyebrow">ШАГ 01 · {doc.mode==='ai'?'ИНТЕРВЬЮ':'АНКЕТА'}</div><h2>{doc.mode==='ai'?'Расскажите о договорённости':'Соберём основные условия'}</h2></div><span className="round-icon">{doc.mode==='ai'?<Sparkles size={19}/>:<Pencil size={19}/>}</span></div>
    {doc.mode==='form'?<>{state?.aiPaused&&<p role="status">Пока можно заполнить и сохранить анкету. Составление черновика временно приостановлено.</p>}<p className="muted intro">Заполняйте только то, что уже согласовано. Неизвестные сведения будут отмечены в черновике.</p><div className="form-step-tabs">{['Стороны и задача','Деньги и сроки','Важные детали','Реквизиты'].map((t,i)=><button key={t} onClick={()=>setFormStep(i)} className={formStep===i?'active':''}>{i+1}. {t}</button>)}</div><div data-guide="form-fields" className="form-fields">{fields(doc.kind).filter(f=>f.group===formStep).map(f=><label className="field" key={f.key}><span>{f.label}</span><textarea rows={['subject','payment','acceptance','detailsA','detailsB'].includes(f.key)?3:2} maxLength={6000} placeholder={f.placeholder} value={facts[f.key]||''} onChange={e=>{setFacts({...facts,[f.key]:e.target.value});setSaved(false)}}/></label>)}{formStep===2&&<label className="field"><span>Что ещё важно учесть?</span><textarea rows={4} maxLength={15000} placeholder="Особые пожелания и обстоятельства. В режиме анкеты они сохранятся как заметка для проверки." value={context} onChange={e=>{setContext(e.target.value);setSaved(false)}}/></label>}</div><div className="form-footer"><button className="text-button" onClick={()=>run('Сохраняем',saveForm)} disabled={saved||!!busy}><Check size={16}/>Сохранить</button>{formStep<3?<button className="button primary" disabled={!!busy} onClick={()=>run('Сохраняем условия',async()=>{await saveForm();setFormStep(formStep+1)})}>Продолжить<ArrowRight size={16}/></button>:<button data-guide="draft-next" className="button primary" disabled={!!busy||state?.aiPaused} onClick={()=>action('generate')}>Составить черновик<ArrowRight size={16}/></button>}</div></>:<><div className="chat-messages">{doc.messages.map(m=><div key={m.id} className={`chat-message ${m.role}`}><div className="chat-avatar">{m.role==='assistant'?<Mark small/>:'Вы'}</div><div><strong>{m.role==='assistant'?'Criterion':'Вы'}</strong><p>{m.text}</p></div></div>)}<div ref={scrollRef}/></div>{!documentAi&&<p role="status">Интервью временно приостановлено. Сохранённые сообщения доступны для чтения.</p>}{errorPlace==='interview'&&errorBox}<form data-guide="interview-input" className="chat-input" onSubmit={e=>{e.preventDefault();if(message.trim())action('message',{text:message.trim()})}}><textarea ref={interviewField} rows={3} disabled={!documentAi} placeholder="Ваш ответ или вопрос…" aria-label="Сообщение Criterion" value={message} onChange={e=>setMessage(e.target.value)} maxLength={12000}/><button className="button primary" aria-label="Отправить сообщение" disabled={!documentAi||!!busy||!message.trim()}><Send size={18}/></button></form><div className={`chat-bottom ${interviewReady?'interview-ready':''}`}><span role="status">{interviewReady?<><CheckCircle2 size={16}/><span><strong>Условия собраны — можно продолжать</strong><small>Следующий шаг — подтверждение условий, выбор пакета и оплата.</small></span></>:'Недостающие данные можно уточнить позже'}</span><button data-guide="draft-next" className={`button draft-cta ${interviewReady&&!busy?'draft-cta-ready':''}`} disabled={!documentAi||!!busy} onClick={()=>action('generate')}>Перейти к черновику<ArrowRight size={16}/></button></div></>}
   </section><aside className="interview-aside"><span className="eyebrow">КАРТОЧКА ДОГОВОРА</span><h3>{KINDS.find(k=>k.id===doc.kind)?.name}</h3><dl>{fields(doc.kind).slice(0,6).map(f=><div key={f.key}><dt>{f.label}</dt><dd className={facts[f.key]?'':'not-set'}>{facts[f.key]||'Пока не указано'}</dd></div>)}</dl><div className="aside-note"><ShieldCheck size={22}/><h4>Вы контролируете результат</h4><p>Перед скачиванием сможете изменить любой пункт и проверить замечания.</p></div><div className="aside-note subtle"><Info size={18}/><p>{doc.mode==='ai'?'Уточняйте условия прямо в диалоге. Когда всё будет готово, переходите к черновику.':state?.ai?'ИИ подготовит текст договора по условиям, которые вы указали в анкете.':'Анкета заполняет базовую структуру без ИИ. Свободный текст не преобразуется в юридические условия автоматически.'}</p></div></aside></div>:locked?<><PackageCheckout key={doc.id} guest={guestId===doc.id} comparing={packagePhase==='choose'} onCompare={value=>setChoosingPackageFor(value?doc.id:null)} availability={state?.packages} onSelect={id=>selectPackage(id)} doc={doc} checking={pendingId===doc.id&&busy!=='Открываем страницу Т-Банка'} busy={!!busy} ready={Boolean(state?.paymentsReady)} mailEnabled={state?.contractMailReady} testMode={Boolean(state?.paymentTestMode)} email={guestId===doc.id?'':state?.user?.email} onPay={pay} onCancel={cancelPayment} onCheck={()=>checkPayment()} onTest={simulateTestPayment}/>{errorPlace==='checkout'&&errorBox}</>:<div className="review-layout"><div id="review-document" tabIndex={-1} className="paper-column"><div data-guide="review-tools" className="document-toolbar"><span><FileText size={16}/>{previewVersion?`Просмотр версии ${previewVersion}`:'Текст договора'}</span><div>{previewVersion?<button className="text-button" onClick={()=>setPreviewVersion(null)}>Текущая версия</button>:!edit&&!pendingRevision&&doc.stage!=='final'?<button className="text-button" disabled={!!busy} onClick={()=>{setEditSections(structuredClone(doc.sections));setEdit(true)}}><Pencil size={15}/>Редактировать</button>:null}{edit&&<><button className="text-button" onClick={()=>setEdit(false)}>Отменить</button><button data-guide="save-edits" className="button primary small-button" disabled={!!busy} onClick={()=>action('edit',{sections:editSections})}>Сохранить</button></>}</div></div><article className={`contract-paper ${edit?'editing':''}`}><div className="paper-brand"><Mark small/>CRITERION<span>{doc.stage==='final'?'ИТОГОВАЯ ВЕРСИЯ':'ЧЕРНОВИК'}</span></div><ContractSections doc={doc} sections={edit?editSections:(currentSections??[])} editing={edit} disabled={!!busy} onChange={setEditSections}/><footer>Criterion · {doc.stage==='final'?'Версия выбрана пользователем':'Черновик для согласования'}</footer></article><div className="document-downloads"><button className="text-button" disabled={docDirty||!!busy} onClick={()=>exportDoc('txt')}>Скачать TXT<Download size={14}/></button><span>Проверьте условия и незаполненные поля перед подписанием.</span></div></div>
   <aside className="review-aside"><div className="review-tabs">{[['review','Проверка'],['history','Версии'],['context','Контекст']].map(([k,t])=><button key={k} className={tab===k?'active':''} onClick={()=>setTab(k as typeof tab)}>{t}{k==='review'&&<span>{doc.issues.filter(i=>i.severity!=='info').length}</span>}</button>)}</div>
    {tab==='review'&&<><div className="review-summary"><span className="review-circle"><ShieldCheck size={25}/></span><h3>{doc.stage==='final'?'Итоговая версия сохранена':doc.issues.some(i=>i.severity!=='info')?'Осталось уточнить детали':'Текст готов к просмотру'}</h3><p>{pendingRevision?'Сначала выберите, какие правки применить. Замечания относятся к исходному тексту.':doc.engine==='ai'&&doc.reviewedAt?'ИИ проверил текст. Просмотрите замечания и подтвердите итоговую версию.':doc.engine==='ai'?'После правок проверьте выбранные условия. Замечания пересчитаны без обращения к ИИ.':'Проверены заполненность и отдельные расхождения в условиях. Юридические риски не оценивались.'}</p></div>{!doc.reviewedAt&&<div className="warning-small">После изменения текста запустите проверку заново.</div>}<div className="issue-list">{doc.issues.map((issue,i)=><div className={`issue ${issue.severity}`} key={`${issue.id}-${i}`}><div className="issue-title"><span/>{issue.title}</div><p>{issue.detail}</p>{issue.source&&<small>Источник: {issue.source}</small>}{issue.sectionId&&<button className="text-button" onClick={()=>document.getElementById(`section-${issue.sectionId}`)?.scrollIntoView({behavior:'smooth',block:'center'})}>К разделу<ArrowUpRight size={13}/></button>}</div>)}</div>
    {!pendingRevision&&doc.stage!=='final'&&<>{!demo&&!testPayment&&doc.billing?.state==='paid'&&<p className="ai-allowance" role="status">Осталось ИИ-операций: <strong>{doc.billing.aiRemaining} из 2</strong>. Подготовка предпросмотра расходует одну операцию, даже если отклонить всё. Применение правок не расходует дополнительных операций. Повторная проверка с ИИ учитывается отдельно.</p>}<button className="button secondary full" disabled={!!busy||edit||Boolean(documentAi&&aiExhausted)} onClick={()=>action('review',{localReview:!documentAi})}><RefreshCw size={16}/>{documentAi?'Проверить с ИИ':'Проверить заполненность'}</button>{documentAi&&<form className="revision-input" onSubmit={e=>{e.preventDefault();if(!previewVersion&&!edit&&message.trim())action('revise',{text:message.trim()})}}><label htmlFor="revision-text">Уточните условия</label><textarea id="revision-text" aria-describedby="revision-hint" rows={3} maxLength={12000} placeholder="В пункте 4.2 замените «5 рабочих дней» на «7 рабочих дней»" value={message} onChange={e=>setMessage(e.target.value)}/><small className="muted" id="revision-hint">Если фраза повторяется, укажите номер пункта. При неоднозначной замене документ останется прежним.</small><button className="button secondary full" disabled={!!busy||edit||!!previewVersion||aiExhausted||!message.trim()}><Sparkles size={15}/>Показать правки ИИ</button></form>}<button className="button primary full finish" disabled={!!busy||edit} onClick={()=>{setError(null);setConfirm('finalize')}}>Сохранить итоговую версию<Check size={16}/></button></>}{doc.stage==='final'&&<><button data-guide="download-document" className="button primary full" onClick={()=>exportDoc('docx')}><Download size={16}/>Скачать Word</button><button className="text-button reopen" disabled={!!busy} onClick={()=>action('reopen')}>Вернуться к редактированию</button></>}
    </>}
    {tab==='history'&&<div className="history-panel"><h3>Каждое изменение сохранено</h3><p className="muted">Предыдущие версии можно просмотреть и восстановить.</p>{doc.versions.slice().reverse().map(v=><div className="version" key={v.number}><span className="version-number">{v.number}</span><div><strong>{v.label}</strong><small>{new Date(v.at).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}</small><div><button className="text-button" disabled={!!busy||!!pendingRevision||edit} onClick={()=>setPreviewVersion(v.number)}>Посмотреть</button>{v.number!==doc.versions.at(-1)?.number&&<button className="text-button" disabled={!!busy||!!pendingRevision||edit} onClick={()=>action('restore',{version:v.number})}>Восстановить</button>}</div></div></div>)}</div>}
    {tab==='context'&&<div className="context-panel"><h3>Исходные условия</h3><dl>{Object.entries(doc.facts).filter(([,v])=>v).map(([k,v])=><div key={k}><dt>{fields(doc.kind).find(f=>f.key===k)?.label||k}</dt><dd>{v}</dd></div>)}</dl>{doc.context&&<><h4>Особые пожелания</h4><p>{doc.context}</p></>}{doc.messages.filter(m=>m.role==='user').length>0&&<><h4>Ответы в интервью</h4>{doc.messages.filter(m=>m.role==='user').map(m=><p key={m.id}>{m.text}</p>)}</>}<div className="aside-note"><p>Здесь собраны сведения, на основе которых подготовлен договор. Сверьте их с вашими договорённостями.</p></div></div>}
   </aside></div>}
  </div>}
  {view==='settings'&&<div className="page settings-page"><div className="eyebrow">ВАШЕ ПРОСТРАНСТВО</div><h1>Аккаунт</h1><p className="lead">Вход, восстановление доступа и условия работы с договором.</p><div className="setting-card"><div className="setting-icon"><ShieldCheck/></div><div><h3>Аккаунт и сохранение</h3><p>{state?.user?state.user.email:'Для сохранения документов войдите по email и паролю.'}</p><p className="muted">Документы и история принадлежат вашему аккаунту.</p>{state?.user&&<a className="text-button" href="/auth">Подтверждение email и восстановление доступа</a>}</div>{state?.user?<a className="button secondary" href="/auth?logout=1" target="_top"><LogOut size={16}/>Выйти</a>:<button className="button primary" onClick={openAuth}>Вход / Регистрация<ArrowRight size={16}/></button>}</div><div className="setting-card"><div className="setting-icon"><FileText/></div><div><h3>Что входит в подготовку договора</h3><p>Уточнение условий → подготовка черновика → проверка и правки → скачивание в Word.</p><p className="muted">Интервью бесплатно. Договор — 199 ₽; с подписью и видеоразбором — 999 ₽; с подписью и консультацией 60 минут — 3 999 ₽. Во всех пакетах две ИИ-операции после оплаты, ручные правки и скачивание. Разовая оплата.</p></div></div></div>}
  {accountId&&<footer className="workspace-account-id">ID пользователя <span>{accountId}</span></footer>}
 </main>
 {toast&&!error&&<div className="toast" role="status"><CheckCircle2 size={18}/>{toast}</div>}
 {busy&&<div className="busy-indicator" role="status"><LoaderCircle className="spin" size={18}/>{busy}…</div>}
 {authOpen&&<AuthDialog onClose={()=>setAuthOpen(false)} onAuthenticated={async()=>{await load();setAuthRequired(false);setAuthOpen(false);if(view==='home'&&!newKind)router.push('/documents')}}/>}
 {newKind&&<div className="modal-overlay" onClick={closeCreation}><div className="modal" role="dialog" aria-modal="true" aria-label="Новый договор" onClick={e=>e.stopPropagation()}><button className="modal-close icon-button" aria-label="Закрыть" onClick={closeCreation} disabled={!!busy}><X size={21}/></button><div className="eyebrow">НОВАЯ ДОГОВОРЁННОСТЬ</div><h2>Что будем оформлять?</h2><p className="muted">Выберите вид договора. Если не уверены, оставьте «Другая договорённость» и опишите свою ситуацию.</p><div data-guide="contract-kind" className="modal-kind-grid">{[...KINDS.filter(k=>k.id==='other'),...KINDS.filter(k=>k.id!=='other')].map(k=>{const Icon=kindIcon[k.id];return <button key={k.id} aria-pressed={newKind===k.id} className={newKind===k.id?'active':''} onClick={()=>setNewKind(k.id)}><Icon size={20}/><span><strong>{k.name}</strong><small>{k.description}</small></span>{newKind===k.id&&<Check size={16}/>}</button>})}</div><label className="field"><span>Название документа <small>необязательно</small></span><input maxLength={160} placeholder="Например, дизайн сайта для «Севера»" value={newTitle} onChange={e=>setNewTitle(e.target.value)}/></label><div className="mode-options"><button className={newMode==='form'?'active':''} onClick={()=>setNewMode('form')}><Pencil size={17}/><span>Заполнить анкету<small>{state?.aiPaused?'Пока доступно только сохранение условий':state?.ai?'Укажите условия в удобных полях':'Без ИИ · базовая структура'}</small></span></button><button className={newMode==='ai'?'active':''} disabled={!state?.ai} onClick={()=>setNewMode('ai')}><Sparkles size={17}/><span>Интервью с ИИ<small>{state?.ai?'Вопросы под вашу задачу':'Сейчас недоступно'}</small></span></button></div><button className="button primary full" disabled={!!busy} onClick={create}>Начать {newMode==='ai'?'интервью':'составление'}<ArrowRight size={17}/></button>{errorBox}<p className="modal-foot">Интервью и просмотр договора бесплатны. {!state?.user&&'Черновик доступен в этом браузере 24 часа. Перед оплатой укажите почту для отправки договора. Пароль не нужен. '}Пакеты от 199 ₽ за договор.</p></div></div>}
 {confirm&&typeof confirm==='object'&&doc&&<div className="modal-overlay">
  <div className="modal compact" role="dialog" aria-modal="true" aria-labelledby="open-payment-title">
   <h2 id="open-payment-title">Удаление черновика</h2>
   {confirm.paymentId!==openPaymentId?<p>Статус заказа изменился. Проверьте договор перед удалением.</p>
     :cancellable?<p>Сначала отмените открытую оплату. После подтверждения отмены вы сможете удалить черновик отдельно.</p>
     :<p>Банк ещё обрабатывает запрос. Проверьте оплату перед удалением.</p>}
   <div className="modal-buttons">
    <button className="button secondary" onClick={()=>setConfirm(null)}>Вернуться</button>
    {confirm.paymentId===openPaymentId&&<button className="button primary" disabled={!!busy} onClick={()=>{
      setConfirm(null);
      if(testPayment)void simulateTestPayment('cancel');
      else if(cancellable)void cancelPayment(false);
      else void checkPayment();
    }}>{cancellable?'Отменить оплату':'Проверить оплату'}</button>}
   </div>
  </div>
 </div>}
 {confirm&&typeof confirm==='string'&&doc&&<div className="modal-overlay"><div className="modal compact" role="dialog" aria-modal="true" aria-label={confirm==='delete'?'Удалить документ':'Сохранить итоговую версию'}><h2>{confirm==='delete'?'Удалить документ?':'Сохранить как итоговый?'}</h2><p>{confirm==='delete'?'Документ и все его версии будут удалены. Это действие нельзя отменить.':'Итоговый статус фиксирует выбранную вами версию. Он не означает, что договор юридически проверен или готов к подписанию.'}</p>{confirm==='finalize'&&doc.issues.some(i=>i.severity!=='info')&&<div className="warning-small">Остались замечания: {doc.issues.filter(i=>i.severity!=='info').length}. Незаполненные поля сохранятся в документе.</div>}{errorBox}<div className="modal-buttons"><button className="button secondary" disabled={!!busy} onClick={()=>{setError(null);setConfirm(null)}}>Отмена</button><button className={`button ${confirm==='delete'?'danger':'primary'}`} disabled={!!busy} onClick={()=>action(confirm,{acknowledge:true})}>{confirm==='delete'?'Удалить':'Просмотрел, сохранить'}</button></div></div></div>}
 </div>
}
