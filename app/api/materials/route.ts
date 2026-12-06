import { z } from 'zod';
import { getDatabase } from '../../../db/sqlite.mjs';
import { saveMaterialsForActiveOwner } from '../../../db/owner-writes.mjs';
import { identity,json,apiDefaults, apiRoute,HttpError,readBody } from '../../../lib/criterion/server';
import { templateSections } from '../../../lib/criterion/ai';
export const PUT = apiRoute('/api/materials', async (req:Request) => {
 const user=await identity();const data=z.object({prompt:z.string().max(20000),template:z.string().max(60000),sources:z.string().max(120000)}).parse(await readBody(req));
 try{const sections=templateSections(data);if(new Set(sections.map(s=>s.id)).size!==sections.length)throw new HttpError(400,'Идентификаторы разделов шаблона должны быть уникальными.')}catch(cause){if(cause instanceof HttpError)throw cause;throw new HttpError(400,'Шаблон: JSON-массив из 3–30 разделов, каждый с уникальным id, title и непустым content.',cause)}
 const updatedAt=new Date().toISOString();
 if (!saveMaterialsForActiveOwner(getDatabase(),user.userId,JSON.stringify(data),updatedAt)) throw new HttpError(401,'Войдите в аккаунт, чтобы сохранить материалы.');
 return json({...data,updatedAt});
});

export const { GET, HEAD, POST, PATCH, DELETE, OPTIONS } = apiDefaults('/api/materials', ['PUT']);
