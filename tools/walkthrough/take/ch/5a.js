await open1('/^Agents$/');
await beat('p-open','Agents'); await press('/^Details$/',null,{rest:1,after:3000}); await tidy();
await beat('p-said','Agents › Morning shop brief'); await ring('/^Did it do its job/',null,{up:1,ms:6000}); await press('/^Yes$/',null,{after:1200});
await beat('p-tests','Agents › Morning shop brief'); await scroll('/^Tests$/',110,'h3,h4'); await press('/^Suggest some$/',null,{rest:1,after:1000}); await until("!/Thinking of some/.test(document.body.innerText)",60000);
console.log(await js("document.body.innerText.match(/\\nTests\\n[\\s\\S]{0,1800}/)?.[0]"));
