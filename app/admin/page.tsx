import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { LayoutDashboard, ClipboardList, CreditCard, UsersRound, ListChecks, Activity, History, Settings2, Files, ArrowLeft, Database } from 'lucide-react';
import { getAccount } from '../../lib/criterion/auth';
import { adminRoles } from '../../lib/criterion/admin-access';
import { AdminSales } from '../../components/admin-sales';
import { AdminTasks } from '../../components/admin-tasks';
import { AdminSettings } from '../../components/admin-settings';
import { AdminRetention } from '../../components/admin-retention';
import { templateView } from '../../lib/criterion/admin-templates';
import { AdminTemplates } from '../../components/admin-templates';
import { AdminActivity, Analytics, ServiceHealth } from '../../components/admin-insights';
import './panel.css';

export const dynamic='force-dynamic';
export const metadata={title:'Панель управления · Criterion',robots:{index:false,follow:false}};
const tabs=[
  ['tasks','Мои задачи','operator',ListChecks],['orders','Заказы','support',ClipboardList],
  ['payments','Платежи','support',CreditCard],['users','Пользователи','support',UsersRound],
  ['overview','Обзор продаж','admin',LayoutDashboard],['settings','Пакеты и команда','admin',Settings2],
  ['templates','Шаблоны и качество','admin',Files],['health','Состояние сервисов','admin',Activity],
  ['retention','Хранение','admin',Database],['history','Журнал действий','admin',History],
] as const;
export default async function AdminPage({searchParams}:{searchParams:Promise<{tab?:string;days?:string;page?:string;task?:string}>}) {
  const params=await searchParams;
  const task=params.tab==='tasks' && typeof params.task==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(params.task)?params.task:undefined;
  const user=await getAccount();
  if (!user) redirect('/auth?return_to='+encodeURIComponent(task?'/admin?tab=tasks&task='+task:'/admin'));
  const roles=adminRoles(user.userId), allowed=tabs.filter(([, , role])=>roles[role]);
  if (!allowed.length) notFound();
  const tab=params.tab??(roles.admin?'overview':allowed[0][0]);
  if (!allowed.some(([id])=>id===tab)) notFound();
  const days=[7,30,90].includes(Number(params.days))?Number(params.days):30;
  const page=/^[1-9]\d{0,6}$/.test(params.page??'')?Number(params.page):1;
  return <div className="staff-shell"><aside className="staff-sidebar"><Link href="/admin" className="staff-brand">Criterion</Link><p className="staff-caption">Панель управления</p>
    <nav aria-label="Разделы управления">{allowed.map(([id,label,,Icon])=><Link href={'/admin?tab='+id} key={id} aria-current={tab===id?'page':undefined}><Icon size={17} aria-hidden="true"/>{label}</Link>)}</nav>
    <Link className="staff-back" href="/documents"><ArrowLeft size={16}/>К договорам</Link></aside>
    <main className="staff-main"><div className="staff-identity">{user.email}</div>
    {(tab==='orders'||tab==='payments'||tab==='users')&&<header className="admin-head"><h1>{allowed.find(([id])=>id===tab)?.[1]}</h1></header>}
    {tab==='tasks'?<AdminTasks key={task} initialTask={task}/>:tab==='orders'||tab==='payments'||tab==='users'?<AdminSales key={tab} view={tab} admin={roles.admin} accountId={user.userId}/>:tab==='settings'?<AdminSettings/>:tab==='retention'?<AdminRetention/>:tab==='templates'?<AdminTemplates initial={templateView('services')}/>:tab==='health'?<ServiceHealth/>:tab==='history'?<AdminActivity page={page}/>:<Analytics days={days}/>}</main></div>;
}
