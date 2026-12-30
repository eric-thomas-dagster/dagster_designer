await beat('s-use','Connections'); await press('/^Use in an agent$/',null,{rest:1,after:2500}); await until("/customers/.test(document.querySelector('[role=dialog]')?.innerText||'')",30000); await show(300);
console.log(await js("document.querySelector('[role=dialog]').innerText.slice(0,900)"));
await press('/customers/','[role=dialog] label,[role=dialog] li',{after:400,dx:8}); await press('/^orders|orders/','[role=dialog] label,[role=dialog] li',{after:400,dx:8}); 
await press('/^(Next|Continue)/','[role=dialog] button',{rest:1,after:1500}); await until("/Untick a column/.test(document.querySelector('[role=dialog]')?.innerText||'')",30000); await show(300);
await beat('s-columns','Connections › What agents may read');
console.log(await js("document.querySelector('[role=dialog]').innerText.slice(0,1500)+' ## '+[...document.querySelectorAll('[role=dialog] input,[role=dialog] textarea')].map(e=>e.type+':'+e.placeholder+'='+e.value.slice(0,20)).join('|')"));
