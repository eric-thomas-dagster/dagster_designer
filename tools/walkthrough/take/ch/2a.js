await open1('/^Agents$/');
await beat('t-open','Agents'); await press('/^Describe it/',null,{rest:1,after:2000}); await tidy();
await beat('t-say','Agents › Describe it'); await press('/^Describe what it should do/','textarea',{after:300}); await write('Make an agent that reads the reviews in data/reviews.csv, picks the customer who needs help most, and writes them a short, friendly reply. Use my Claude. I want to approve the reply before it is used.'); await rest(); 
await beat('t-make','Agents › Describe it'); await press('/^Generate$/',null,{after:1500}); await until("!/Generating|Thinking|Building|Working/.test(document.body.innerText.slice(-1500))&&!/^Generate$/m.test(document.body.innerText)",95000); await sleep(1000); await show(400);
console.log(await js("document.body.innerText.slice(-3500)"));
