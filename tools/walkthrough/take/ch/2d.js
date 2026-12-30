await open1('/^Agents$/'); await js("[...document.querySelectorAll('button')].filter(b=>/^Edit$/.test(b.innerText.trim())).at(-1).classList.add('film-e1')"); await js("document.querySelector('.film-e1').scrollIntoView({block:'center'})"); await sleep(500);
await beat('t-edit','Agents'); await press('/^Edit$/','.film-e1',{rest:1,after:2500}); await tidy(); await show(200); await press('/^Draft reply/','button',{after:900}).catch(()=>{});
await beat('t-who','Agents › Review reply'); await scroll('/^Who does it/',250); await ring('/^Who does it/',null,{up:1,ms:5000}).catch(()=>{});
await beat('t-compare','Agents › Review reply'); await scroll('/^Compare with another AI/',450); await press('/^Compare with another AI/',null,{rest:1,after:1800}); await js("[...[...document.querySelectorAll('[role=dialog]')].at(-1).querySelectorAll('button')].filter(b=>/remove|delete/i.test(b.ariaLabel||b.title||'')).at(-1)?.click()"); await sleep(500); await show(300);
await choose('/Nothing.*Vibe/s','/^Mistral, through Vibe/'); await sleep(400); await show(200); await press('/^Try (them|it)$/','[role=dialog] button',{rest:1,after:1500});
await until("!/\\bStop\\b/.test([...document.querySelectorAll('[role=dialog]')].at(-1).innerText)&&!/Running|Getting ready|Waiting/.test([...document.querySelectorAll('[role=dialog]')].at(-1).innerText)",85000); await sleep(600); await show(400);
await beat('t-pick','Agents › Review reply › Compare'); await show(200);
console.log(await js("[...document.querySelectorAll('[role=dialog]')].at(-1).innerText.slice(0,3500)"));
