import type {accountReasons} from '../lib/criterion/admin-accounts';

export const accountReasonLabels:Record<(typeof accountReasons)[number],string> = {
  support_request:'Обращение клиента',
  security:'Безопасность',
  duplicate:'Дублирующий аккаунт',
  test_cleanup:'Удаление тестовых данных',
  administration:'Администрирование',
};
