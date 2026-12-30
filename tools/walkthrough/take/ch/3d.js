await open1('/^Map$/'); await sleep(2500);
await js("(()=>{const n=[...document.querySelectorAll('.react-flow__node')].find(n=>/^help_docs_graph/.test(n.innerText));const b=[...n.querySelectorAll('button')].find(b=>/Run this step/.test(b.title||b.ariaLabel||''));b&&b.classList.add('film-g')})()");
await beat('k-map','Map'); await ring('/^help_docs$/',null,{up:2,ms:3500}).catch(()=>{}); await show(300);
await beat('k-run','Map'); await press('/^help_docs_graph/','.react-flow__node',{rest:1,after:2500}); await show(400);
if(await js(has('/^Run$/'))) await press('/^Run$/','button',{after:1500});
await until("/things found/.test(document.body.innerText)&&!/Running/.test(document.body.innerText)",100000);
await beat('k-see','Map'); await show(500); await ring('/things found/',null,{up:1,ms:4000}).catch(()=>{});
