await click('/^Approval/','.react-flow__node'); await sleep(500);
await beat('g-keep','Agents › Morning shop brief › Canvas'); await press('/^Save$/',null,{after:1500}); await until("!/Saving|Adding to|Saves/.test(document.body.innerText)",50000); await sleep(1500); await show(300);
await beat('g-wait','Agents'); if(await js("[...document.querySelectorAll('button')].some(b=>/^Back$/.test(b.innerText.trim())&&b.offsetParent)")) await press('/^Back$/',null,{after:2500}); console.log(await js("document.body.innerText.slice(330,800)"));
