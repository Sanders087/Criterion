import type {Contract} from './domain.ts';

export type GuideStep = {id:string;target:string;title:string;body:string};
export type PackagePhase = 'conditions'|'choose'|'confirm';
export type GuidanceContext = {
  view:string;
  choosingKind?:boolean;
  doc:Contract|null;
  editing:boolean;
  previewing:boolean;
  formStep:number;
  packagePhase?:PackagePhase;
  paymentPending?:boolean;
  userSignedIn:boolean;
};

const step=(id:string,target:string,title:string,body:string):GuideStep=>({id,target:`[data-guide="${target}"]`,title,body});

/** Presentation only: guidance follows server-owned document/payment state and never changes it. */
export function nextGuidance(context:GuidanceContext):GuideStep|null {
  const {view,doc,editing,previewing,formStep,packagePhase,userSignedIn}=context;
  if(context.choosingKind)return step('choose-contract-kind','contract-kind','Выберите вид договора',
    'Выберите подходящий вид договора. Если не уверены, оставьте «Другая договорённость» — этот вариант выбран по умолчанию. Затем опишите свою ситуацию своими словами.');
  if(view==='home'||view==='documents')return step('new-contract','new-contract','Начните с нового договора',
    userSignedIn?'Выберите тип договорённости. Затем расскажите об условиях — в интервью или удобной анкете.':'Выберите тип договорённости. Начните без регистрации. Перед оплатой укажите почту для получения договора.');
  if(view!=='document'||!doc||previewing||(!userSignedIn&&doc.id!=='example'))return null;
  if(doc.billing?.state==='refunded'||doc.order?.paymentStatus==='REFUNDED')return null;

  if(!doc.sections.length){
    if(doc.mode==='ai')return doc.stage==='ready'
      ?step('draft-ready','draft-next','Условия собраны — можно продолжать',
        'Перейдите к черновику. Дальше вы подтвердите собранные условия, выберете пакет и увидите итоговую сумму перед оплатой.')
      :step('interview-answer','interview-input','Расскажите о договорённости',
        'Опишите ситуацию своими словами и отправьте ответ. Критерион задаст уточняющие вопросы; к черновику можно перейти, когда условия собраны.');
    if(formStep>=3)return step('form-draft-ready','draft-next','Перейдите к подготовке черновика',
      'Проверьте реквизиты и нажмите «Составить черновик». Затем подтвердите условия и выберите пакет. Неизвестные сведения останутся отмечены для уточнения.');
    const index=Math.max(0,formStep);
    return step(`form-${index}`,'form-fields',['Стороны и задача','Деньги и сроки','Важные детали'][index]||'Заполните условия',
      'Укажите то, о чём уже договорились. Если какое-то условие пока неизвестно, его можно уточнить позже. После заполнения нажмите «Продолжить».');
  }

  if(doc.billing?.locked||doc.billing?.state==='unpaid'){
    const phase=packagePhase||(doc.selectedPackage?'confirm':'conditions');
    if(doc.billing?.testOrder&&phase!=='choose')return step('test-checkout','test-checkout','Проверьте тестовый заказ',
      doc.billing.testOrder.status==='NEW'?'Можно сменить пакет, подтвердить тестовую оплату для выдачи услуг или отменить её. Банк не участвует.':'Выберите пакет для новой тестовой оплаты.');
    if(phase==='choose')return step('choose-package','packages','Выберите подходящий пакет',
      'Сравните состав и стоимость всех вариантов. Во все пакеты входит договор; дополнительные услуги отличаются. Выбор пакета сам по себе ничего не списывает.');
    if(context.paymentPending||doc.billing?.checkRequired||doc.billing?.activePayment)return step('check-payment','check-payment','Проверьте статус платежа',
      doc.billing?.activePayment?.canCancel
        ?'Если передумали, нажмите «Отменить оплату» или «Сменить пакет». После подтверждения отмены банком можно начать новую оплату.'
        :'Нажмите «Проверить оплату», чтобы узнать результат в банке. Если оплата прошла, откроется оплаченный пакет.');
    if(phase==='conditions')return step('confirm-conditions','confirm-conditions','Проверьте собранные условия',
      'Просмотрите условия договора и подтвердите, что готовы выбрать пакет. Это ещё не оплата.');
    return step('confirm-order','order-confirmation','Проверьте заказ перед оплатой',
      'Здесь указаны выбранный пакет, его состав, условия получения и итоговая сумма. При необходимости смените пакет. Оплата выполняется отдельно — только по вашему нажатию.');
  }
  if(editing)return step('save-edits','save-edits','Сохраните ваши правки',
    'Когда закончите редактирование, сохраните изменения. Если решили оставить прежний текст, нажмите «Отменить».');
  if(doc.stage!=='final')return step('review-document','review-tools','Проверьте договор и уточните детали',
    'Прочитайте договор. Чтобы изменить формулировки, нажмите «Редактировать». Замечания и выбор итоговой версии находятся в блоке «Проверка договора».');

  const order=doc.order;
  if(order?.paid&&!order.complete){
    if(order.snapshot.consultationMinutes>0&&order.consultationStatus==='offered')return step('consultation-confirm','consultation-confirm','Подтвердите время консультации',
      'Проверьте предложенные дату, время и указанный часовой пояс. Подтвердите запись, если это время вам подходит.');
    return step('order-results','order-results','Результаты вашего заказа — здесь',
      'Договор уже доступен для скачивания. В этом блоке появятся предусмотренные вашим пакетом подписанный документ, видео или сведения о консультации. Статусы показывают, что ещё ожидается.');
  }
  return step('download-document','download-document','Скачайте договор',
    'Сохраните документ в Word для согласования с контрагентом и подписания. Перед отправкой проверьте реквизиты и незаполненные поля.');
}
