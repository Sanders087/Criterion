'use client';
import {useId} from 'react';

// maxLength can silently turn a pasted email into a different, valid address.
const limit=64;
export function useDeliveryEmailLimit(value:string,hintId?:string){
  const errorId=useId();
  const tooLong=value.trim().length>limit;
  return {
    tooLong,
    inputProps:{
      'aria-invalid':tooLong||undefined,
      'aria-describedby':tooLong?[errorId,hintId].filter(Boolean).join(' '):hintId,
    },
    warning:tooLong&&<div id={errorId} role="alert" className="auth-error">Укажите адрес не длиннее {limit} символов.</div>,
  };
}
