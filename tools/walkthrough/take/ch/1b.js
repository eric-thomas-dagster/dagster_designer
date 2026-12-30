await beat('needs','Agents › Build an agent'); await ring('/^What it needs here/',null,{up:1}); 
await beat('files','Agents › Build an agent'); await scroll('/^What may it use/',110); await choose('/It may read files/','/^It may read files/'); 
await beat('try','Agents › Build an agent'); await scroll('/^See what it does/',420); await press('/^Try it$/',null,{after:900}); await until("/It worked|Didn.t work/.test(document.body.innerText)",80000); 
await beat('answer','Agents › Build an agent'); await scroll('/^(It worked)/',120).catch(()=>{}); await show(300); rest();
await beat('add','Agents › Build an agent'); await press('/^Add$/',null,{rest:1,after:1500}); await until("!document.querySelector('[role=dialog]')",60000); await sleep(3000); await show(300);
console.log(await js("document.querySelector('[role=dialog]')?.innerText??document.body.innerText.slice(-2500)"));
