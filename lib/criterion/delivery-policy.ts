// Aliases are constants controlled by each SQL statement.
export const deliveryAllowed=(orderId:string)=>
  `NOT EXISTS(SELECT 1 FROM delivery_controls dc WHERE dc.order_id=${orderId} AND dc.held=1)`;
export const keySuffix=(generation:number)=>generation?'-r'+generation:'';
