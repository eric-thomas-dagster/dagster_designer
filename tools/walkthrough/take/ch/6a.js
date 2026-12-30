await open1('/^Map$/'); await sleep(2000); await click('/^(Schedules)/'); await sleep(6000); await click('/^Map$/'); await sleep(2500); await tidy(); await js("[...document.querySelectorAll('button')].filter(b=>/^(Dismiss|Close)$/.test(b.ariaLabel||'')).forEach(b=>b.click())"); await sleep(500);
await beat('l-map','Map'); await show(300);
await beat('l-clock','Schedules & triggers'); await press('/^Schedules/',null,{rest:1,after:3500}); await tidy(); await show(300); await ring('/^Every day at/',null,{up:1,ms:4000}).catch(()=>{});
await beat('l-alerts','Alerts'); await press('/^Alerts$/',null,{rest:1,after:2500}); await tidy(); await press('/^Set up a message$/',null,{rest:1,after:2000}); await show(400);
console.log(await js("document.querySelector('[role=dialog]')?.innerText.slice(0,800)||location.href+document.body.innerText.slice(-900)"));
