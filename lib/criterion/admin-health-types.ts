export const systemNames = {
  sqlite: 'База данных',
  piiDetector: 'Детектор ПДн',
  ai: 'ИИ',
  resend: 'Почта',
  bank: 'Т-Банк',
  paymentGateway: 'Платёжный шлюз',
  googleCalendar: 'Google Calendar и Meet',
  all: 'Весь цикл',
} as const;

export type SystemTest = keyof typeof systemNames;
export type CheckStep = { label: string; status: 'passed' | 'failed' | 'skipped' | 'scheduled'; detail: string;
  calendarPreview?: { startAt: number; deleteAt: number } };
export type CheckReport = { target: SystemTest; checkedAt: string; steps: CheckStep[]; reviewerReady?:boolean };
