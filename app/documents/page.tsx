import {redirect} from 'next/navigation';
import {getAccount} from '../../lib/criterion/auth';
import Workspace from '../workspace';

export const dynamic = 'force-dynamic';
export const metadata = {title: 'Мои документы · Criterion', robots: {index: false, follow: false}};

export default async function DocumentsPage() {
  if (!await getAccount()) redirect('/auth?return_to=%2Fdocuments');
  return <Workspace initialView="documents"/>;
}
