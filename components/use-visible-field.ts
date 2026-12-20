'use client';
import {useEffect,useRef} from 'react';

// Software keyboards may shrink the visual viewport without resizing the page.
// Keep short message forms together with Send. Long forms scroll only to the field.
export function useVisibleField<T extends HTMLTextAreaElement|HTMLInputElement>(){
  const ref=useRef<T>(null);
  useEffect(()=>{
    const viewport=window.visualViewport;
    function reveal(){
      const field=ref.current;
      if(!field||field!==document.activeElement)return;
      const form=field.form;
      const target=form&&form.offsetHeight<=(viewport?.height??window.innerHeight)?form:field;
      target.scrollIntoView({block:'nearest',behavior:'instant'});
    }
    viewport?.addEventListener('resize',reveal);
    return ()=>viewport?.removeEventListener('resize',reveal);
  },[]);
  return ref;
}
