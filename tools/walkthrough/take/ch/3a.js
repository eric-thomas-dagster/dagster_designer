await open1('/^Agents$/');
await beat('k-start','Agents'); await ring('/^What your agents know/',null,{up:2});
await beat('k-templates','Templates'); await press('/^Templates$/',null,{after:2500}); await press('/^Build a knowledge base/',null,{rest:1,after:2000});
await beat('k-source','Templates › Build a knowledge base'); await press('/^A spreadsheet/',null,{rest:1,after:900}); await press('/tickets\\.csv/','input',{after:300}); await write('data/help_docs.csv'); await press('/^Use this source$/',null,{after:1500}); await until("!/Reading|Adding|Loading/.test(document.body.innerText.slice(-3000))&&!/Use this source/.test(document.body.innerText)",60000);
await beat('k-form','Templates › Build a knowledge base'); await show(300);
console.log(await js("[...document.querySelectorAll('input,select')].filter(e=>e.offsetParent).map(e=>(e.labels?.[0]?.innerText||e.placeholder||'').slice(0,40)+'='+e.value+(e.checked??'')).join('\\n')"));
