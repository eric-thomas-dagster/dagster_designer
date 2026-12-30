await beat('p-add','Agents › Morning shop brief'); await js("[...document.querySelectorAll('button')].filter(b=>/^Add$/.test(b.innerText.trim())).at(-1).classList.add('film-b')"); await press('/^Add$/','.film-b',{after:900}); await js("[...document.querySelectorAll('button')].filter(b=>/^Add$/.test(b.innerText.trim())).at(0).classList.add('film-a')"); await press('/^Add$/','.film-a',{after:1200});
await beat('p-run','Agents › Morning shop brief'); await scroll('/^Tests$/',90,'h3,h4'); await press('/^Run (all|the|\\d|both|them)/',null,{rest:1,after:1500}); await until("!/Running|to go|Checking/.test(document.body.innerText.match(/\\nTests\\n[\\s\\S]{0,2500}/)?.[0]||'')",80000);
console.log(await js("document.body.innerText.match(/\\nTests\\n[\\s\\S]{0,1500}/)?.[0]"));
await beat('p-receipts','Agents › Morning shop brief'); await scroll('/^Receipts$/',150,'h3'); await press('/^See the receipt$/',null,{rest:1,after:2500}); await tidy(); await show(500);
await beat('p-receipt','Agents › Morning shop brief › Receipt'); await show(200); 
console.log(await js("document.querySelector('[role=dialog]')?.innerText.slice(0,2500)"));
