import type { Metadata } from 'next';
import {APP_VERSION} from '../lib/criterion/version';
import './globals.css';
import './brand-theme.css';
import './ux112.css';
import './ux113.css';
import './ux114.css';
import './ux116.css';
import './ux117.css';
import './ux119.css';
import './ux121.css';
import {CriterionIntro} from '../components/criterion-intro';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = {title:`Criterion ${APP_VERSION} — договорённости на бумаге`,description:'Создавайте, проверяйте и сохраняйте договоры в одном рабочем пространстве.',icons:{icon:[{url:'/favicon.ico',type:'image/x-icon'},{url:'/favicon-96.png',sizes:'96x96',type:'image/png'},{url:'/favicon.svg',type:'image/svg+xml',sizes:'any'}]}};
export default function RootLayout({children}:Readonly<{children:React.ReactNode}>){return <html lang="ru" data-criterion-intro="pending"><body><CriterionIntro/>{children}</body></html>}
