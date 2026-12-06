import Workspace from './workspace';
import {cookies} from 'next/headers';
import {COOKIE} from '../lib/criterion/auth';
export const dynamic = 'force-dynamic';
export default async function Page(){
  const guestEntry=!(await cookies()).has(COOKIE);
  return <Workspace guestEntry={guestEntry}/>;
}
