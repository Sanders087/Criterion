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
import {CriterionIntro} from '../components/criterion-intro';
export const metadata: Metadata = {title:`Criterion ${APP_VERSION} — договорённости на бумаге`,description:'Создавайте, проверяйте и сохраняйте договоры в одном рабочем пространстве.',icons:{icon:'/favicon.svg'}};
export default function RootLayout({children}:Readonly<{children:React.ReactNode}>){return <html lang="ru" data-criterion-intro="pending"><body><CriterionIntro/>{children}</body></html>}
