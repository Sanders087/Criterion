import {createHash} from 'node:crypto';
import {isVideoLink} from './video-limits';

// Old personal URLs may contain a bearer token. Only the authenticated
// navigation response can reveal the destination; this key grants no access.
export function legacyVideoKey(id:string,url:string|null){
  if(!url||!isVideoLink(url))return null;
  return createHash('sha256').update(JSON.stringify([id,url])).digest('hex');
}

export function legacyVideoPath(id:string,url:string|null){
  const key=legacyVideoKey(id,url);
  if(!key)return null;
  return '/api/service-orders/'+encodeURIComponent(id)+'/video?link='+key;
}
