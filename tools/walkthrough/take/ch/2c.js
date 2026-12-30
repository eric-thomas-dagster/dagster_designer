await open1('/^Agents$/'); await js("[...document.querySelectorAll('button')].filter(b=>/^Run$/.test(b.innerText.trim())).forEach((x,i)=>x.classList.add('film-r'+i))");
await beat('t-run','Agents'); await press('/^Run$/','.film-r1',{rest:1,after:2500}); await until("/Waiting for you/.test(document.body.innerText)",85000); await sleep(1500); await js("[...document.querySelectorAll('button')].filter(b=>/^Dismiss$/.test(b.ariaLabel||'')).forEach(b=>b.click())"); await show(500);
await beat('t-reply','Agents'); await scroll('/^Waiting for you/',90); await show(300);
console.log(await js("document.body.innerText.match(/Waiting for you[\\s\\S]{0,1200}/)?.[0]"));
