await open1('/^Agents$/');
await beat('s-open','Connections'); await press('/^Connections$/',null,{rest:1,after:2500}); await tidy(); await show(200);
await beat('s-pick','Connections'); await press('/^Search all/','input',{after:300}); await write('duckdb'); await sleep(600); await show(200); await press('/^DuckDB$/',null,{rest:1,after:2000}); await show(200);
await beat('s-file','Connections › DuckDB');
console.log(await js("(document.querySelector('[role=dialog]')||document.querySelector('main')).innerText.slice(0,1500)+' ## '+[...document.querySelectorAll('input')].filter(e=>e.offsetParent).map(e=>(e.labels?.[0]?.innerText||'')+'/'+e.placeholder+'='+e.value).join('|')"));
