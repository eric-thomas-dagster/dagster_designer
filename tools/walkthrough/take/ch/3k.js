await js("document.querySelectorAll('textarea')[0].closest('.overflow-y-auto').scrollTop=99999"); await sleep(400);
await beat('s-try','Connections › Build an agent'); await press('/^Try it$/',null,{rest:1,after:1500}); await until("!/\\bStop\\b|Working|Asking|Starting/.test(document.body.innerText.slice(-900))",80000); await sleep(800); await show(300);
console.log(await js("document.body.innerText.slice(-1500)"));
