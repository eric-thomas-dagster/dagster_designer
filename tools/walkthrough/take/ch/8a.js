await open1('/^Insights$/'); await sleep(1500);
await js("[...document.querySelectorAll('button')].find(b=>/^Settings$/.test(b.ariaLabel||b.title||''))?.classList.add('setbtn')");
await beat('c-set','Settings'); await press('/./','.setbtn',{after:1000}); await press('/^Use from other AI apps$/','button',{rest:1,after:1500}); await show(400);
await beat('c-apps','Settings › Use from other AI apps'); await ring('/^Claude Code/','li,div',{secs:2,rest:1}).catch(e=>console.log(e.message)); await js("[...document.querySelectorAll('[role=dialog] *')].find(e=>e.scrollHeight>e.clientHeight+30&&/auto|scroll/.test(getComputedStyle(e).overflowY))?.classList.add('scr')"); await scroll('/^Mistral Vibe$/',430); await show(300);
console.log(await js("(document.querySelector('[role=dialog]')||document.body).innerText.slice(-1800)"));
